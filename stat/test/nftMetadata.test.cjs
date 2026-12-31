const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const axios = require('axios');
const {safeFetch} = require('../service/common/security/safeFetch');
const {getNFTMeta} = require('../service/nftchecker/NFTMetaUtil');
const {NFTPreviewService} = require('../service/nftchecker/NFTPreviewService');

const address = '0x8000000000000000000000000000000000000001';
const metadata = {name: '云', image: 'ipfs://sample/image.png'};
const publicRecord = {address: '8.8.8.8', family: 4};

function read(uri) {
    const cfx = {Contract: () => ({tokenURI: async () => uri})};
    return getNFTMeta(cfx, address, 42n, '', 'tokenURI');
}

test('rejects the entire DNS answer when any address is non-public', async t => {
    const request = t.mock.method(axios, 'get', async () => ({data: 'unused'}));
    const lookup = t.mock.method(dns, 'lookup');
    for (const ip of ['10.1.2.3', '::1', 'fe90::1', '::ffff:10.1.2.3', '::ffff:a01:203', '2001:db8::1']) {
        lookup.mock.mockImplementation(async () => [publicRecord, {address: ip}]);
        await assert.rejects(safeFetch('https://metadata.example/item'));
    }
    assert.equal(request.mock.callCount(), 0);
});

test('HTTP and HTTPS connect only to the validated DNS results, including IPFS gateways', async t => {
    const records = [publicRecord, {address: '2001:4860:4860::8888', family: 6}];
    const lookup = t.mock.method(dns, 'lookup', async () => records);
    const transport = t.mock.method(axios, 'get', async () => ({data: JSON.stringify(metadata)}));
    for (const uri of ['http://metadata.example/item', 'ipfs://sample/item']) {
        assert.deepEqual((await read(uri)).meta, metadata);
        const [url, options] = transport.mock.calls.at(-1).arguments;
        const {hostname, protocol} = new URL(url);
        assert.equal(protocol, uri.startsWith('ipfs:') ? 'https:' : 'http:');
        assert.equal(options.maxRedirects, 0);
        assert.equal(options.proxy, false);
        assert.equal(options.maxContentLength, 1024 * 1024);
        const agent = protocol === 'https:' ? options.httpsAgent : options.httpAgent;
        const answers = await new Promise((resolve, reject) => agent.options.lookup(hostname, {all: true},
            (error, entries) => error ? reject(error) : resolve(entries)));
        assert.deepEqual(answers, records);
    }
    assert.equal(lookup.mock.callCount(), 2);
});

test('inline JSON and base64 use the same 1 MiB UTF-8 boundary', async () => {
    const json = JSON.stringify(metadata);
    const full = json.padEnd(json.length + 1024 * 1024 - Buffer.byteLength(json));
    const encode = body => 'data:application/json;base64,' + Buffer.from(body).toString('base64');
    for (const format of [body => body, encode]) {
        assert.deepEqual((await read(format(full))).meta, metadata);
        await assert.rejects(read(format(full + ' ')), {code: 50602});
    }
    await assert.rejects(read(JSON.stringify({...metadata, name: '云'.repeat(350000)})), {code: 50602});
});

test('metadata errors retain business codes without upstream text or URLs', async t => {
    t.mock.method(dns, 'lookup', async () => [publicRecord]);
    const request = t.mock.method(axios, 'get', async () => { throw Error('upstream-marker'); });
    const uri = 'https://metadata.example/item';
    const clean = code => error => error.code === code && !/metadata.example|upstream-marker/.test(error.message);
    const cfx = {Contract: () => ({tokenURI: async () => { throw Error('upstream-marker'); }})};
    await assert.rejects(getNFTMeta(cfx, address, 42n, '', 'tokenURI'), clean(50601));
    await assert.rejects(read(uri), clean(50602));
    request.mock.mockImplementation(async () => ({data: 'upstream-marker'}));
    await assert.rejects(read(uri), clean(50603));
    request.mock.mockImplementation(async () => ({data: 'null'}));
    await assert.rejects(read(uri), clean(50605));
    request.mock.mockImplementation(async () => ({data: '{}'}));
    await assert.rejects(read(uri), clean(50605));
});

test('failed localization keeps the original name without logging upstream details', async t => {
    const monitor = require('../monitor/ErrorMonitor');
    const log = t.mock.method(monitor, 'safeAddErrorLog', async () => {});
    t.mock.method(dns, 'lookup', async () => [publicRecord]);
    t.mock.method(axios, 'get', async () => { throw Error('upstream-marker'); });
    const localization = {uri: 'https://metadata.example/{locale}'};
    const token = {hex40id: 11, type: 'ERC721'};
    t.mock.method(require('../model/Token').Token, 'findOne', async () => token);
    t.mock.method(require('../service/TokenQuery').TokenQuery, 'detectTokenType', async () => token);
    t.mock.method(require('../service/nftchecker/NFTIndexer').NftMeta, 'findOne', async () => null);
    const detail = {...metadata, localization, dynamic: true};
    const cfx = {Contract: () => ({tokenURI: async () => JSON.stringify(detail)})};
    const preview = new NFTPreviewService({cfx, ipfsGatewaySync: {}});
    const result = await preview.getNFTInfo({contractAddress: address, tokenId: 42n, forceFlush: true});
    assert.deepEqual(result.imageName, {en: '云', zh: '云'});
    assert.deepEqual(result.detail.metadata, detail);
    assert.equal(log.mock.callCount(), 1);
    for (const call of log.mock.calls) {
        assert.doesNotMatch(call.arguments[2].message, /upstream-marker|metadata.example/);
    }
});

test('IP literals are classified directly without DNS', async t => {
    const lookup = t.mock.method(dns, 'lookup', async () => []);
    const request = t.mock.method(axios, 'get', async () => ({data: 'ok'}));
    for (const host of ['127.0.0.1', '[::1]', '[::ffff:10.1.2.3]']) {
        await assert.rejects(safeFetch('https://' + host + '/item'));
    }
    assert.equal(request.mock.callCount(), 0);
    for (const host of ['8.8.8.8', '[2001:4860:4860::8888]', '[::ffff:8.8.8.8]']) {
        assert.equal(await safeFetch('https://' + host + '/item'), 'ok');
    }
    assert.equal(lookup.mock.callCount(), 0);
});
