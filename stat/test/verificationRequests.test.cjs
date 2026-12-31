const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const http = require('node:http');
const test = require('node:test');
const {ContractQuery} = require('../service/ContractQuery');
const {AbiSignature} = require('../model/ContractInfo');
const config = require('../config/StatConfig');
const api = require('../../open-api/ApiServer');
const {checkVerifyStatus} = require('../../open-api/service/OpenContractService');
const {handleException} = require('../../open-api/router/middleware');

const selector = '0xa9059cbb';
const signature = 'transfer(address,uint256)';

async function fixture(t, redirect = false) {
    const requests = [];
    const server = http.createServer((req, res) => {
        req.resume();
        requests.push([req.method, req.url]);
        if (redirect && req.url !== '/other') {
            res.writeHead(307, {Location: '/other'});
            return res.end();
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({isJobCompleted: true, results: [{signature, fullFormat: 'function ' + signature}]}));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const verifyUrl = 'http://127.0.0.1:' + server.address().port + '/verification';
    const noProxy = process.env.no_proxy;
    process.env.no_proxy = '127.0.0.1';
    const old = config.ConfigInstance;
    config.ConfigInstance = {verification: {url: verifyUrl}};
    t.after(() => {
        if (noProxy === undefined) delete process.env.no_proxy;
        else process.env.no_proxy = noProxy;
        config.ConfigInstance = old;
        server.close();
    });
    const query = Object.assign(Object.create(ContractQuery.prototype), {verifyUrl, verifyEnable: true});
    const writes = t.mock.method(AbiSignature, 'bulkCreate', async () => []);
    t.mock.method(require('../monitor/ErrorMonitor'), 'safeAddErrorLog', async () => {});
    t.mock.method(api, 'getApiService', () => ({contractQuery: query}));
    return {query, requests, writes};
}

test('invalid verification IDs return a parameter error before any request', async t => {
    const {query, requests} = await fixture(t);
    const id = randomUUID();
    for (const value of [null, 42, [id], 'invalid', id.slice(0, 14) + '1' + id.slice(15),
        id.slice(0, 19) + '0' + id.slice(20), id + ' ']) {
        await assert.rejects(query.checkVerification(value), {code: 50101, status: 600});
    }
    const ctx = {request: {query: {guid: 'invalid'}}};
    await handleException(ctx, () => checkVerifyStatus(ctx));
    assert.equal(ctx.body.code, 50101);
    assert.deepEqual(requests, []);
});

test('OpenAPI accepts UUID v4 job IDs without changing the success response', async t => {
    const {requests} = await fixture(t);
    const guid = randomUUID().toUpperCase();
    const ctx = {request: {query: {guid}}};
    await checkVerifyStatus(ctx);
    assert.equal(ctx.body.data, 'Pass - Verified');
    assert.deepEqual(requests, [['GET', '/verification/verify/' + guid]]);
});

test('only a valid selector can fetch and persist ABI signatures', async t => {
    const {requests, writes} = await fixture(t);
    for (const value of ['invalid', '0x123', [selector]]) {
        assert.deepEqual(await ContractQuery.listMethodABIBySourcify(value), []);
    }
    assert.equal(writes.mock.callCount(), 0);
    assert.deepEqual(requests, []);
    const list = await ContractQuery.listMethodABIBySourcify(selector);
    assert.equal(list[0].hash, selector);
    assert.equal(list[0].signature, signature);
    assert.deepEqual(requests, [['GET', '/verification/abi/' + selector]]);
    assert.equal(writes.mock.callCount(), 1);
    assert.deepEqual(writes.mock.calls[0].arguments[0], list);
});

test('verification GET and POST stop at a redirect', async t => {
    const {query, requests} = await fixture(t, true);
    const guid = randomUUID();
    await assert.rejects(query.checkVerification(guid), {code: 307});
    await assert.rejects(query.verifyFromCrossChain({chainId: 1029, address: 'example'}), {code: 307});
    assert.deepEqual(requests, [
        ['GET', '/verification/verify/' + guid],
        ['POST', '/verification/verify/crosschain/1029/example'],
    ]);
});

test('an ABI redirect cannot produce a database write', async t => {
    const {requests, writes} = await fixture(t, true);
    assert.deepEqual(await ContractQuery.listMethodABIBySourcify(selector), []);
    assert.deepEqual(requests, [['GET', '/verification/abi/' + selector]]);
    assert.equal(writes.mock.callCount(), 0);
});

test('verification heartbeat stops at a redirect', async t => {
    const {query, requests} = await fixture(t, true);
    let tick;
    query.startLoopSchedule = (_name, _delay, run) => { tick = run; };
    query.heartBeat();
    await tick();
    assert.deepEqual(requests, [['GET', '/verification/health']]);
});

test('unrelated GETs using the compiler helpers still follow redirects', async t => {
    const {query, requests} = await fixture(t, true);
    const url = new URL('/compiler', query.verifyUrl).href;
    assert.equal((await query._getJsonRequest({url})).status, 200);
    assert.equal((await ContractQuery._getJsonRequestByAxios({url})).status, 200);
    assert.deepEqual(requests.map(([, path]) => path), ['/compiler', '/other', '/compiler', '/other']);
});
