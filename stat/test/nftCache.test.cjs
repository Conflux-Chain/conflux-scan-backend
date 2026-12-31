const test = require('node:test');
const assert = require('node:assert/strict');
const {Sequelize} = require('sequelize');
const {format} = require('js-conflux-sdk');
const {NFTPreviewService} = require('../service/nftchecker/NFTPreviewService');
const {MetaStatus, NftMeta} = require('../service/nftchecker/NFTIndexer');
const {CensorService} = require('../service/censor/CensorService');
const {CONST: {CENSOR_STATUS}} = require('../service/common/constant');
const {Token} = require('../model/Token');
const {TokenQuery} = require('../service/TokenQuery');
const api = require('../../open-api/ApiServer');
const {getNFTPreview, listNFTTokens} = require('../../open-api/service/OpenNFTService');

const contract = format.address('0x8000000000000000000000000000000000000001', 1029);
const key = {contractId: 7, tokenId: '42'};
const meta = {name: 'One', image: 'https://example.org/image'};
const current = () => NftMeta.findOne({where: key, raw: true});

function preview(t, load) {
    const token = {hex40id: key.contractId, type: 'ERC721'};
    t.mock.method(Token, 'findOne', async () => token);
    t.mock.method(TokenQuery, 'detectTokenType', async () => token);
    const cfx = {Contract: () => ({tokenURI: async () => JSON.stringify(await load())})};
    const service = new NFTPreviewService({cfx, ipfsGatewaySync: {}});
    t.mock.method(service, 'getNFTOwnerInfo', async () => ({type: 'ERC721'}));
    return service;
}

test('pending and accepted names give identical preview, detail and OpenAPI responses', async t => {
    let censorStatus = CENSOR_STATUS.ACCEPT;
    t.mock.method(NftMeta, 'findOne', async () => ({
        ...key, status: MetaStatus.SUCCESS, censorStatus, uri: 'ipfs://sample', content: JSON.stringify(meta)
    }));
    const service = preview(t, () => assert.fail('unexpected contract read'));
    const nftCheckerService = {listNftTokensForOpenApi: async () => ({list: [{contract, tokenId: '42'}]})};
    t.mock.method(api, 'getApiService', () => ({nftPreviewService: service, nftCheckerService}));
    async function responses() {
        const params = {contractAddress: contract, tokenId: 42n};
        const ctx = {request: {query: {contract, tokenId: '42', withMetadata: 'true', withBrief: 'true'}}, set() {}};
        await getNFTPreview(ctx);
        const single = ctx.body;
        await listNFTTokens(ctx);
        assert.equal(single.data.name, meta.name);
        assert.equal(ctx.body.data.list[0].name, meta.name);
        return [await service.getNFTInfo(params), await service.getNFTInfo({...params, withDetail: true}), single, ctx.body];
    }
    const accepted = await responses();
    censorStatus = CENSOR_STATUS.TO_CENSOR;
    assert.deepEqual(await responses(), accepted);
});

const socketPath = process.env.NFT_TEST_MYSQL_SOCKET;
test('NFT cache consistency in MySQL', {skip: !socketPath}, async t => {
    const db = new Sequelize('nft_cache_test', process.env.NFT_TEST_MYSQL_USER || 'root', '', {
        dialect: 'mysql', dialectOptions: {socketPath}, logging: false, pool: {max: 1, min: 1}
    });
    t.after(() => db.close());
    NftMeta.register(db);
    NftMeta.removeAttribute('id');
    t.beforeEach(async () => {
        await db.query('DROP TEMPORARY TABLE IF EXISTS nft_metadata');
        await db.query(`CREATE TEMPORARY TABLE nft_metadata (
            contractId BIGINT, tokenId VARCHAR(78), epochNumber BIGINT, status INT, retry INT DEFAULT 0,
            errorType INT DEFAULT 0, error TEXT, censorStatus INT DEFAULT 0, uri MEDIUMTEXT, content MEDIUMTEXT,
            createdAt DATETIME, updatedAt DATETIME, PRIMARY KEY(contractId, tokenId))`);
        await NftMeta.create({...key, epochNumber: 12, status: MetaStatus.SUCCESS, censorStatus: CENSOR_STATUS.ACCEPT,
            uri: 'ipfs://sample', content: JSON.stringify(meta)});
    });
    const refresh = (t, load) => preview(t, load).getNFTInfo({contractAddress: contract, tokenId: 42n, forceFlush: true});

    await t.test('refresh preserves review for unchanged names and requeues changed names', async t => {
        await refresh(t, () => ({...meta, description: 'new'}));
        assert.equal((await current()).censorStatus, CENSOR_STATUS.ACCEPT);
        await refresh(t, () => ({...meta, name: 'Two'}));
        const row = await current();
        assert.equal(JSON.parse(row.content).name, 'Two');
        assert.equal(row.status, MetaStatus.SUCCESS);
        assert.equal(row.censorStatus, CENSOR_STATUS.TO_CENSOR);
    });

    await t.test('static cache misses persist and failed rows recover', async t => {
        await NftMeta.destroy({where: key});
        const service = preview(t, () => meta);
        const params = {contractAddress: contract, tokenId: 42n};
        await service.getNFTInfo(params);
        assert.equal((await current()).censorStatus, CENSOR_STATUS.TO_CENSOR);
        await NftMeta.update({status: MetaStatus.FAILURE, content: null, uri: null}, {where: key});
        await service.getNFTInfo(params);
        assert.equal((await current()).status, MetaStatus.SUCCESS);
    });

    for (const flag of ['dynamic', 'mutable']) {
        await t.test(flag + ' removes the old static entry and the next preview fetches again', async t => {
            let version = 1;
            const service = preview(t, () => ({...meta, name: 'V' + ++version, [flag]: true}));
            const params = {contractAddress: contract, tokenId: 42n};
            assert.equal((await service.getNFTInfo({...params, forceFlush: true})).imageName.en, 'V2');
            assert.equal(await current(), null);
            assert.equal((await service.getNFTInfo(params)).imageName.en, 'V3');
            assert.equal(await current(), null);
        });
    }

    await t.test('failed refresh keeps the last usable content', async t => {
        const before = await current();
        await assert.rejects(refresh(t, () => ({})), {code: 50605});
        await assert.rejects(refresh(t, () => ({...meta, dynamic: true, image: {}})), {code: 50602});
        assert.deepEqual(await current(), before);
    });

    await t.test('dynamic refresh leaves processing rows and concurrent updates alone', async t => {
        await refresh(t, async () => {
            await NftMeta.update({content: JSON.stringify({...meta, name: 'ONE'})}, {where: key});
            return {...meta, dynamic: true};
        });
        assert.equal(JSON.parse((await current()).content).name, 'ONE');
        for (const status of [MetaStatus.INIT, MetaStatus.PROCESSING, MetaStatus.FAILURE]) {
            await NftMeta.update({status}, {where: key});
            await refresh(t, () => ({...meta, mutable: true}));
            assert.equal((await current()).status, status);
        }
    });

    await t.test('a late review cannot mask a newer name', async () => {
        await NftMeta.update({censorStatus: CENSOR_STATUS.TO_CENSOR}, {where: key});
        const reviewer = new CensorService(null, {enable: false}, {});
        reviewer.itemsPerTime = {nft: 1};
        let reviewed;
        reviewer.censorWithCache = async name => {
            reviewed = name;
            await NftMeta.update({content: JSON.stringify({...meta, name: 'Two'})}, {where: key});
            return {conclusionType: CENSOR_STATUS.REJECT};
        };
        await reviewer.censorNFTs();
        assert.equal(reviewed, 'One');
        const row = await current();
        assert.equal(JSON.parse(row.content).name, 'Two');
        assert.equal(row.censorStatus, CENSOR_STATUS.TO_CENSOR);
        reviewer.censorWithCache = async () => ({conclusionType: CENSOR_STATUS.ACCEPT});
        await reviewer.censorNFTs();
        assert.equal((await current()).censorStatus, CENSOR_STATUS.ACCEPT);
    });
});
