//@ts-ignore
import {Conflux, format} from "js-conflux-sdk";
import {
    AddressTransactionIndex,
    BLOCK_PAGE_MARK_SIZE,
    BlockRowMark, buildBlockExt,
    countNonMarkBlockRows,
    countNonMarkTxRows, FailedTx,
    FullBlock, FullBlockExt,
    FullTransaction,
    IBlockRowMark, IFailedTx,
    IFullBlock,
    ITxnRowMark, LEN_txExecErrorMsg, loadMaxBlockEpoch,
    markBlockPosition,
    markTxPosition,
    TxnRowMark
} from "../model/FullBlock";
import {Hex40Map, makeId, makeIdV} from "../model/HexMap";
import {fmtDtUTC} from "../model/Utils";
import {Transaction,QueryTypes,UniqueConstraintError, Op} from "sequelize"
import {
    diffCount,
    KEY_FILL_BLOCK_PROPS_EPOCH,
    KEY_FILL_BLOCK_REWARD_EPOCH,
    IS_EVM2,
    KEY_FULL_BLOCK_COUNT,
    KEY_FULL_TX_COUNT,
    KV
} from "../model/KV";
import {PreloadMap} from "./SyncBase";
import {batchFetchBlock, HOUR, noVerboseAddr} from "./common/utils";
import {PowSidePosSync} from "./pos/PowSidePosSync";
import {Contract} from "../model/Contract";
import {sleep} from "./tool/ProcessTool";
import {PosRegister} from "../model/PoS";
import {ConfigInstance, FirstBlockNo, NoCoreSpace} from "../config/StatConfig";
import {cfxSafeEpochReceipts} from "../TokenTransferSync";
import {Block} from "js-conflux-sdk/dist/types/rpc/types/formatter";
import {incDailyAddressCount} from "../model/StatAddress";
import {BatchBlockTx, IDBAction} from "./BatchDBTx";
import {SyncBlockSchema, SyncReporter} from "../monitor/InfluxWorker";
import {FullMinerBlock} from "../model/FullMinerBlock";
import {safeAddErrorLog} from "../monitor/ErrorMonitor";
import {StuckChecker} from "../monitor/Monitor";
import {saveAuthBlockStub} from "./eip/eip7702";
import {ISync4337txParam, pop4337data, setupEntrypointIds, sync4337txOfEpoch} from "./eip/eip4337";
import {PQSignature} from "../model/PQSignature";

// Do not care the value
const CODE_REWIND = 20201029
export const CODE_OK = 0
const CODE_CONTINUE = 2020102903
const CODE_EMPTY_BLOCK = 2020102907
export class FullBlockService {
    public cfx: Conflux;
    public latestConfirmEpoch = 0;
    public latestStateEpoch = -1
    public maxEpochOfBlock = 0
    preLoadMap:PreloadMap
    private powSidePosSync: PowSidePosSync;
    batchBlockTx: BatchBlockTx;
    private reporter: SyncReporter;
    constructor(cfx:Conflux) {
        this.cfx = cfx;
        this.preLoadMap = new PreloadMap(this.loadEpochData.bind(this), 50)
        this.powSidePosSync = new PowSidePosSync(cfx);
        this.batchBlockTx = new BatchBlockTx();
        this.reporter = new SyncReporter(ConfigInstance.influxDB);
    }
    lastReportTime = 0;
    // sync metrics
    private metrics = {
        elapsedMs: 0,
        ms : 0,
        bulkSaveMs: 0,
        executedTxCount : 0,
        addressTxCount: 0,
        blockCount: 0,
        //
        queryFullNodeTime: 0,
        pureRpcTime: 0,
        procTime: 0,
        buildTime: 0,
        saveBlockTime: 0,
        saveTxTime: 0,
        saveAddrTxTime: 0,
        diffBlockCntTime: 0,
        diffTxCntTime: 0,
    }
    // sync metrics end
    private previousPivotHash:string
    public checkReOrg = true
    public isEvm = false

    private async resetPreviousPivotHash(useWhichEpoch:number) {
        let maxAtDb = await FullBlock.findOne({
            where: {epoch: useWhichEpoch, pivot: true}
        });
        console.log(`use max block ${maxAtDb.epoch} ${maxAtDb.hash}`)
        this.previousPivotHash = maxAtDb.hash
    }
    public async run(always = false) : Promise<void> {
        let retryStuckChecker = new StuckChecker(`BlockSync`, 10);
        let maxEpoch:number = await loadMaxBlockEpoch(NaN)
        if (isNaN(maxEpoch)) {
           maxEpoch = FirstBlockNo - 1 // will +1 below
        } else {
            await this.resetPreviousPivotHash(maxEpoch)
        }
        this.reporter.connect(SyncBlockSchema);
        await FullBlockService.checkBlockCountKV()
        await FullBlockService.checkTxCountKV()
        await FullBlockService.adjustFirstBlockTime();
        await this.powSidePosSync.init()
        await this.updateEpochNumber();
        await setupEntrypointIds();
        this.isEvm = await KV.getSwitch(IS_EVM2);
        if (this.latestStateEpoch - maxEpoch > this.batchBlockTx.safeCatchupGap) {
            this.preLoadMap.initTasks(maxEpoch + 1, this.batchBlockTx.initialTaskCount);
            // only enable it at startup
            this.batchBlockTx.enable = true;
        }
        const that = this
        this.lastReportTime = Date.now();
        const repeat = async ()=>{
			try {
                await fnUnsafe();
            } catch (e) {
                safeAddErrorLog('sync', 'block', e).then()
                console.log(`${__filename} failed to sync: `, e)
                await sleep(5_000)
                process.exit(1) // restart to clear batch data in memory
            }
        }
        const fnUnsafe = async ()=>{
            const wantEpoch = maxEpoch + 1;
            let ret
            ret = await that.syncBlockByEpoch(wantEpoch).catch(err=>{
                const errStr = `${err}`
                if (errStr.includes('Lock wait timeout exceeded;')) {
                    console.log(`lock time out at epoch ${wantEpoch}:`, err)
                } else if (errStr.includes('invalid block assumption')) {
                    console.log(`sync block fail at epoch ${wantEpoch}: invalid block assumption, will retry`)
                } else {
                    console.log(`sync block fail at epoch ${wantEpoch}`, err)
                }
                return {code: CODE_CONTINUE, message: err.message};
            })
            if (ret.code === CODE_REWIND) {
                maxEpoch -= 1;
            } else if (ret.code === CODE_CONTINUE) {
                // try again
                const msg = ` try again epoch ${maxEpoch+1
                }: ${ret.message || 'no message'}`;
                console.log(msg);
                retryStuckChecker.push(msg);
                await sleep(5_000)
                if (this.batchBlockTx.fullBlock?.length) {
                    console.log(`restart , batch data is not empty`);
                    process.exit(5)
                }
                await this.updateEpochNumber()
            } else if (ret.code === CODE_EMPTY_BLOCK) {
                console.log(` empty block at epoch ${ret.epoch}, ${ret.message}`)
                await sleep(5_000)
                await this.updateEpochNumber()
            } else {
                maxEpoch += 1
                retryStuckChecker.ok();
            }
            if ( maxEpoch % BLOCK_PAGE_MARK_SIZE === 0 && maxEpoch > BLOCK_PAGE_MARK_SIZE) {
                let avoidReOrg = 1000;
                Promise.all([
                    markTxPosition(BLOCK_PAGE_MARK_SIZE, maxEpoch - avoidReOrg),
                    markBlockPosition(BLOCK_PAGE_MARK_SIZE, maxEpoch - avoidReOrg)
                ]).then()
                // adjust tx count cache
                await  FullBlockService.checkTxCountKV(true).catch(e=>{
                    console.log(`check tx count kv:`, e)
                });
            }
            if (always) {
                setTimeout(repeat, 0)
            }
        }
        return repeat()
    }

    public async updateEpochNumber() {
        while(true) {
            try {
                this.latestStateEpoch = await this.cfx.getEpochNumber('latest_state');
                break
            } catch (e) {
                console.log(`failed to update epoch number: ${e.message}`);
                await sleep(1_000);
            }
        }
    }

    public static async adjustFirstBlockTime() {
        const [b0, b1, b2] = await FullBlock.findAll({
            order:[['epoch', 'asc']], limit: 3,
        })
        if (!b0 || !b1 || !b2) {
            return;
        }
        const gap = b1.createdAt.getTime() - b0.createdAt.getTime();
        if (gap > HOUR) {
            const b0t = new Date(b1.createdAt.getTime()
                - (b2.createdAt.getTime() - b1.createdAt.getTime())
            );
            //
            console.log(`fix block ${b0.epoch} time ${b0.createdAt.toLocaleString()} to ${b0t.toLocaleString()}`);
            await FullBlock.update({
                createdAt: b0t,
            }, {where: {epoch: b0.epoch}, limit: 1});
        }
    }

    public static async checkTxCountKV(update = false) {
        const cnt = await KV.getNumber(KEY_FULL_TX_COUNT, NaN)
        if (!isNaN(cnt) && !update) {
            console.log(`tx count in KV: ${cnt}`)
            return
        }
        let maxOne:ITxnRowMark = await TxnRowMark.findOne({order: [["id", "desc"]], limit: 1})
        if (maxOne === null) {
            maxOne = {id:0, epoch:-1, blockPosition:-1, txPosition: -1}
        }
        const nonMarkRows = await countNonMarkTxRows(maxOne)
        const countNow = nonMarkRows + maxOne.id;
        console.log(`upsert full txn count KV: ${countNow}, non mark rows: ${nonMarkRows}`)
        if (update) {
            return KV.saveNumber(KEY_FULL_TX_COUNT, countNow, undefined)
        }
        return KV.create({key: KEY_FULL_TX_COUNT, value: countNow.toString()});
    }
    public static async checkBlockCountKV(update = false) {
        const cnt = await KV.getNumber(KEY_FULL_BLOCK_COUNT, NaN)
        if (!isNaN(cnt) && !update) {
            console.log(`block count in KV: ${cnt}`)
            return
        }
        const maxBlock = await FullBlock.findOne({order:[['epoch','desc']]})
        if (maxBlock === null) {
            return KV.create({key: KEY_FULL_BLOCK_COUNT, value: '0'})
        }
        if (maxBlock.epoch < BLOCK_PAGE_MARK_SIZE) {
            // The system may just starts, has a few records.
            let countNow = (await FullBlock.count()).toString();
            console.log(`set block count to ${countNow}, as system just starts.`);
            return KV.create({key: KEY_FULL_BLOCK_COUNT, value: countNow});
        }
        let maxOne:IBlockRowMark = await BlockRowMark.findOne({order: [["id", "desc"]], limit: 1})
        if (maxOne === null) {
            maxOne = {id:0, epoch:-1, position: -1}
        }
        const nonMarkRows = await countNonMarkBlockRows(maxOne)
        const countNow = nonMarkRows + maxOne.id;
        console.log(`create full block count KV: ${countNow}, non mark rows: ${nonMarkRows}`)
        if (update) {
            return KV.saveNumber(KEY_FULL_BLOCK_COUNT, countNow, undefined)
        }
        return KV.create({key: KEY_FULL_BLOCK_COUNT, value: countNow.toString()});
    }
    public async loadEpochData(minEpochNumber: number) {
        let start = Date.now();
        const [rewardList, hashes] = await Promise.all([
            // @ts-ignore
            this.cfx.getBlockRewardInfo(minEpochNumber).catch(async err=>{
                const msg = `${err}`
                if (msg.includes('expected a numbers with less than largest epoch number.')) {
                    // https://developer.conflux-chain.org/docs/conflux-doc/docs/json_rpc/#the-epoch-number-parameter
                } else if (msg.includes('Invalid parameters: epoch')){
                    // try again
                } else {
                    console.log(`loadEpochData: get reward info fail at epoch ${minEpochNumber}: ${msg}`)
                }
                return [];
            }),
            this.cfx.getBlocksByEpochNumber(minEpochNumber).catch(err=>{
                const msg = `${err}`
                if (msg.includes('expected a numbers with less than largest epoch number.')) {

                } else {
                    // console.log(`FullBlock: fetch blocks by epoch number fail, epoch ${minEpochNumber}.`, err)
                }
                return []
            }),
        ])

        if (hashes.length === 0) {
            return {
                code: CODE_EMPTY_BLOCK, message: "block list is empty", blockCount: 0, epoch: minEpochNumber, rpcTime: Date.now() - start, procTime: 0,
            }
        }
        const pivot = hashes[hashes.length-1];
        const [receipts, blockList] = await Promise.all([
            cfxSafeEpochReceipts(this.cfx, minEpochNumber, pivot),
            batchFetchBlock(this.cfx, hashes, pivot, minEpochNumber).then(res=>res as (Block & any)[]),
        ]);

        if (hashes.length !== receipts.length && minEpochNumber !== 0) {
            const msg = `block list length ${hashes.length} mismatch receipts length ${receipts?.length
            } at epoch ${minEpochNumber}`;
            // console.log(msg)
            return {code: CODE_CONTINUE, message: msg, blockList:[], rewardList:[], latest_state: this.latestStateEpoch, rpcTime: Date.now() - start, procTime: 0, buildTime: 0}
        }
        const rpcTime = Date.now() - start; start = Date.now();
        // fill tx receipts to block-> tx
        let code = 0
        let message = 'ok'
        let dumpInfo = false;
        let hasAuthTx = false;
        for (let idx = 0; idx < blockList.length; idx++){
            let blk = blockList[idx];
            if (minEpochNumber === 0) {
                blk.gasUsed = blk.gasUsed ?? 0;
            } else if (blk.transactions.length !== receipts[idx].length) {
                code = CODE_CONTINUE
                message = `block's txs length ${blk.transactions.length} != ${receipts[idx].length
                } at epoch ${minEpochNumber}, block index ${idx}`
                console.log(message)
                break;
            }
            for (let txIdx = 0; txIdx < blk.transactions.length; txIdx++){
                let tx = blk.transactions[txIdx];
                tx.receipt = (receipts[idx]||[])[txIdx]
                const st = tx.receipt?.outcomeStatus
                if (st != 1 && st != 0
                  && ((tx.status == null && st == 2/*not executed*/) || tx.status == st /*consistent, non-fail, non-success*/)
                ) {
                    continue
                }
                if (tx.receipt?.type === 4) {
                    hasAuthTx = true;
                }
                // check consistency
                if (minEpochNumber === 0) {
                } else if (tx.blockHash !== blk.hash
                    || tx.receipt.epochNumber != minEpochNumber
                    || tx.receipt.transactionHash !== tx.hash
                    || (tx.status !== st && !ConfigInstance.noCoreSpace)
                    || tx.receipt.blockHash !== blk.hash) {
                    message = `properties mismatch, 
                     \n block              ${blk.hash} at position ${idx
                    }\n tx block hash      ${tx.blockHash
                    }\n receipt block hash ${tx.receipt.blockHash
                    }\n tx         hash    ${tx.hash} status ${tx.status
                    }\n receipt tx hash    ${tx.receipt.transactionHash} status ${st
                    }\n receipt epoch ${tx.receipt.epochNumber} , expected ${minEpochNumber
                    }\n pivot at           ${pivot} block count ${blockList.length
                    }`
                    code = CODE_CONTINUE
                    dumpInfo = true;
                    break;
                }
            }
            if (code !== 0) {
                break;
            }
        }
        if (dumpInfo) {
            console.log(`-- dump rpc result, epoch ${minEpochNumber}`);
            for (let idx = 0; idx < blockList.length; idx++) {
                let blk = blockList[idx];
                    console.log(`* block ------- ${blk.hash} epoch ${blk.epochNumber} tx count ${blk.transactions.length} pos ${idx}`);
                for (let txIdx = 0; txIdx < blk.transactions.length; txIdx++) {
                    let tx = blk.transactions[txIdx];
                    tx.receipt = (receipts[idx] || [])[txIdx];
                    console.log(`  tx block hash ${tx.blockHash}`);
                    console.log(`  rcpt blk hash ${tx.receipt?.blockHash} epoch ${tx.receipt?.epochNumber}`);
                    console.log(`~ tx            ${tx.hash} status ${tx.status}  index ${txIdx}`);
                    console.log(`  receipt       ${tx.receipt?.transactionHash} status ${tx.receipt?.outcomeStatus}`);
                }
            }
        }
        const preLoadResult = {
            code, message, blockList, rewardList,
            latest_state: this.latestStateEpoch,
            receipts, blockHashes: hashes, rpcTime,
            dbActionArr: [],
            procTime: Date.now()-start,
            buildTime: 0, hasAuthTx,
        };
        if (code != 0) {
            return preLoadResult;
        }
        start = Date.now();
        await this.buildBlockByEpoch(minEpochNumber, preLoadResult)

        if (this.isEvm) {
            const data4337 = await sync4337txOfEpoch({
                receipts, blocks: blockList, blockTime: preLoadResult['blockTime'], txFn: null
            } as unknown as ISync4337txParam).catch(e=>{
                e['epoch'] = minEpochNumber;
                safeAddErrorLog("block", "sync4337tx", e);
                return null;
            })
            if (data4337) {
                preLoadResult.dbActionArr.push(data4337);
            }
        }
        preLoadResult.buildTime = Date.now() - start;
        return preLoadResult;
    }
    async buildHexIds(blockList, dt:Date) : Promise<Map<string, number>> {
        const map = new Set<string>()
        for (const block of blockList) {
            for (const txInfo of block.transactions) {
                if (!map.has(txInfo.from)) {
                    map.add(txInfo.from)
                }
                if (txInfo.to && txInfo.to !== '0x' && txInfo.to !== txInfo.from) {
                    map.add(txInfo.to)
                }
                if (txInfo.receipt?.contractCreated && txInfo.receipt?.contractCreated !== '0x') {
                    map.add(txInfo.receipt.contractCreated)
                }
            }
        }
        const templates = []
        const base32arr =  []
        map.forEach(base32=>{
            templates.push(makeId(format.hexAddress(base32), undefined, {dt}));
            base32arr.push(base32)
        })
        return Promise.all(templates).then(hexArr=> {
            const map = new Map<string, number>()
            hexArr.forEach( (bean,idx) => {
                // console.log(`build id ${templates[idx].base32} == ${bean.hex} == ${bean.id}`)
                map.set(base32arr[idx], bean.id)
            })
            return map;
        })
    }
    static syncFailedTx(epoch, txInfo) : IFailedTx {
        const receipt = txInfo.receipt
        let msg = receipt["txExecErrorMsg"] || '';
        if (msg.length >= LEN_txExecErrorMsg) {
            msg = msg.substr(0, LEN_txExecErrorMsg-4)
        }
        return {epoch, blockPosition: txInfo.blockPosition, txPosition: txInfo.txPosition,
        gasFee: receipt["gasFee"], txExecErrorMsg: msg}
    }
    public async syncBlockByEpoch(minEpochNumber: number) : Promise<{code:number, message?:string, blockCount?:number, epoch?:number,executedTxnCount?:number}> {
	    let start = Date.now()
	    let preLoadResult = await this.preLoadMap.pop(minEpochNumber);
	    let now = Date.now();
	    let metrics = this.metrics;
        metrics.queryFullNodeTime += now - start;
	    metrics.pureRpcTime += preLoadResult.rpcTime;
	    metrics.procTime += preLoadResult.procTime;
	    if (preLoadResult.code !== 0) {
		    return preLoadResult
	    }
        metrics.buildTime += preLoadResult.buildTime;
        const chk = await this.checkReorg(minEpochNumber, preLoadResult);
        if (chk.code != 0) {
            return chk;
        }
	    if (preLoadResult.latest_state - minEpochNumber > this.batchBlockTx.safeCatchupGap) {
		    this.preLoadMap.startNext();
	    } else if (this.batchBlockTx.enable) {
		    this.batchBlockTx.enable = false;
	    }
        return this.save(minEpochNumber, preLoadResult, start);
    }
    public async checkReorg(minEpochNumber: number, preLoadResult: any) {
        // blockList = blockList.reverse(); // turn to asc order.
        const blockList = preLoadResult.blockList
        // the last one is pivot block.
        let pivotBlock = blockList[blockList.length - 1];
        if (pivotBlock.parentHash !== this.previousPivotHash && minEpochNumber > FirstBlockNo && this.checkReOrg) {
            if (this.batchBlockTx.batchSize > 0) {
                console.log(`----- it should not happen. re-org detected at catchup ----`);
                // restart
                process.exit(0);
            }
            // pivot switch, pop and re-sync previous,
            let preEpoch = minEpochNumber - 1;
            const addresses = new Set<number>();
            const popEpochCondition = {[Op.gte]: preEpoch}
            const [popTx, blocks] = await Promise.all([
                FullTransaction.findAll({where: {epoch: popEpochCondition}}),
                FullBlock.findAll({where: {epoch: popEpochCondition}})
            ])
            const popBlockCount = blocks.length;
            popTx.forEach(tx => {
                addresses.add(tx.fromId)
                addresses.add(tx.toId)
                if (tx.contractCreatedId) {
                    addresses.add(tx.contractCreatedId)
                }
            })
            await FullBlock.sequelize.transaction(async (dbTx) => {
                await Promise.all([
                    FailedTx.destroy({where: {epoch: popEpochCondition}, transaction: dbTx}),
                    FullBlock.destroy({where: {epoch: popEpochCondition}, transaction: dbTx}),
                    Promise.all(blocks.map(b=>FullMinerBlock.destroy({
                        where: {minerId: b.minerId, epoch: b.epoch}, transaction: dbTx,
                    }))),
                    FullTransaction.destroy({where: {epoch: popEpochCondition}, transaction: dbTx}),
                    AddressTransactionIndex.destroy({
                        where: {epoch: popEpochCondition, addressId: [...addresses],},
                        transaction: dbTx
                    }),
                    FullBlockExt.destroy({where: {epoch: popEpochCondition}, transaction: dbTx}),
                    diffCount(KEY_FULL_BLOCK_COUNT, -popBlockCount, dbTx),
                    diffCount(KEY_FULL_TX_COUNT, -popTx.length, dbTx),
                    PosRegister.destroy({where: {epoch: popEpochCondition}, transaction: dbTx}),
                    PQSignature.destroy({where: {epoch: popEpochCondition}, transaction: dbTx}).then(() => undefined),
                    pop4337data(popEpochCondition, dbTx),
                ])
            })
            const message = `pivot hash not match, current epoch ${minEpochNumber
            } = ${pivotBlock.hash}\n previous epoch ${preEpoch} = ${this.previousPivotHash}`
            console.log(`pivot switch detected: `, message)
            await this.resetPreviousPivotHash(preEpoch - 1)
            return {code: CODE_REWIND, message}
        }
        return {code: 0}
    }
    public async buildBlockByEpoch(minEpochNumber: number, preLoadResult: any) {
        const blockList = preLoadResult.blockList
        const rewardList = preLoadResult.rewardList
        let message = "ok";
        let pivotBlock = blockList[blockList.length - 1];

        let blockTime = new Date(pivotBlock.timestamp * 1000);
        preLoadResult.blockTime = blockTime;
        // build block template out of the transaction below.
        for (const [blockIdx, block] of blockList.entries()) {
            if (block.epochNumber !== minEpochNumber) {
                throw new Error(`epoch in block ${block.epoch} != ${minEpochNumber} wanted!`)
            }
            // when gas used is null, the block is not executed yet.
            if (block.gasUsed == null) {
                if (minEpochNumber > 0) {
                    message = `gas used is null, block ${block.hash}`;
                    return {code: CODE_CONTINUE, message};
                }
                block.gasUsed = 0
            }
            block.epoch = minEpochNumber;
            block.pivot = false;
            const reward = minEpochNumber == 0 ? {} : rewardList.find(r => r.blockHash === block.hash) || {}
            let minerBase32 = block.miner;
            let minerHex = format.hexAddress(minerBase32)
            //save address anyway, so use undefined transaction.
            const addrBean = await makeId(minerHex, undefined, {dt: blockTime})
            block.minerId = addrBean.id
            block.totalReward = reward.totalReward || 0;
            block.txFee = reward.txFee || 0;
            block.avgGasPrice = 0
            block.position = blockIdx;
            block.txCount = block.transactions.length // all txn, include packed but not executed
            if (minEpochNumber === 0) {
                block.gasUsed = 0
                // utc '2020-10-28 16:00:00' => '2020-10-29 00:00:00' gmt+8
                block.createdAt = new Date('2020-10-28T16:00:00.000Z')
            } else {
                block.createdAt = blockTime
                block.gasUsed = block.gasUsed || 0
            }
        }
        pivotBlock.pivot = true
        // build transaction template
        const hexMap = await this.buildHexIds(blockList, blockTime);
        const blockBeanArr = preLoadResult.fullBlock = [];
        blockBeanArr.push(...blockList);
        const executedTxArr = preLoadResult.fullTransaction =[];
        const txByAddressArr = preLoadResult.addressTransactionIndex = [];
        const failedTxArr = preLoadResult.failedTX = [];
        const blockExtArr = preLoadResult.fullBlockExt = [];
        const posRegArr = preLoadResult.posRegArr = [];
        const pqSignatureArr = preLoadResult.pqSignature = [];
        await this.powSidePosSync.checkPosRegister(posRegArr, preLoadResult.receipts, minEpochNumber, blockTime, null)

        for (const block of blockList) {
            let sumGasPrice = BigInt(0)
            let sumGasLimit = BigInt(0)
            let sumBurntGasFee = BigInt(0)
            let sumTip = BigInt(0)
            let txsInType = [0, 0, 0]
            let pos = 0
            for (const txInfo of block.transactions) {
                // status has value, fail (!0) or success (0) or genesis epoch.
                // status could be: null(not executed/skipped), 0(success), 1(fail);
                // in receipt, outcomeStatus could be 2 (skipped).
                const st = txInfo.receipt?.outcomeStatus
                if (st == 0 || st == 1 || minEpochNumber === 0) {
                    txInfo.fromId = hexMap.get(txInfo.from) || 0
                    txInfo.toId = hexMap.get(txInfo.to) || 0
                    txInfo.contractCreatedId = hexMap.get(txInfo.receipt?.contractCreated) || 0
                    if (txInfo.contractCreatedId) {
                        const contractBean = {
                            hex40id: txInfo.contractCreatedId, epoch: minEpochNumber,
                            base32: noVerboseAddr(txInfo.receipt.contractCreated),
                            createdAt: blockTime,
                        }
                        await Contract.create(contractBean)
                        .catch(err => console.log(` save contract addr fail: tx ${txInfo.hash
                        } ${JSON.stringify(contractBean)}, `, err))
                    }
                    txInfo.epoch = minEpochNumber;
                    txInfo.blockPosition = block.position
                    txInfo.txPosition = pos++ // it's not the index in RPC data. it's computed, see desc above.
                    txInfo.createdAt = block.createdAt
                    txInfo.dripValue = txInfo.value
                    txInfo.status = minEpochNumber === 0 ? 0 : st
                    txInfo.method = txInfo.data.substr(0, 10)
                    if (txInfo.pqSignature) {
                        pqSignatureArr.push({
                            hash: txInfo.hash,
                            epoch: minEpochNumber,
                            scheme: txInfo.pqSignature.scheme,
                            publicKey: txInfo.pqSignature.publicKey,
                            signature: txInfo.pqSignature.signature,
                        });
                    }
                    txInfo.gasLimit = txInfo.gas // 20231215 cal gasUsedPerSecond
                    txInfo.gasPrice = txInfo.receipt?.effectiveGasPrice || txInfo.gasPrice
                    const receiptGasUsed = Number(txInfo.receipt?.gasUsed || 0);
                    const gasCharged = NoCoreSpace ? receiptGasUsed
                        : Math.max(receiptGasUsed, Math.ceil((Number(txInfo.gas) * 3) / 4))
                    txInfo.gas = (txInfo.receipt?.gasFee || Number(txInfo.gasPrice) * gasCharged) // save gasFee.
                    executedTxArr.push(txInfo)
                    //speed up query transaction of one address
                    txInfo.addressId = txInfo.fromId
                    txByAddressArr.push(txInfo)
                    const dummyTo = txInfo.toId || txInfo.contractCreatedId
                    if (dummyTo && dummyTo !== txInfo.fromId) {
                        const clone = {...txInfo}
                        clone.addressId = dummyTo
                        txByAddressArr.push(clone)
                    }
                    sumGasPrice += txInfo.gasPrice
                    sumGasLimit += txInfo.gasLimit
                    sumBurntGasFee += BigInt(txInfo.receipt?.burntGasFee || 0)
                    sumTip += BigInt(txInfo?.maxPriorityFeePerGas || 0)
                    txsInType[Number(txInfo?.type || 0)]++
                }
                if (st == 1) { // has value and is not zero: failed.
                    failedTxArr.push(FullBlockService.syncFailedTx(minEpochNumber, txInfo))
                }
            }
            block.executedTxnCount = pos
            // 2025.6.21 use value from RPC.
            // if (!NoCoreSpace) { // !NoCoreSpace => hasCoreSpace, share gasLimit
            //     if (block.epochNumber >= StatApp.epochCIP1559Enabled) {
            //         // After the update, rpc will return the actual gasLimit, and we won't need to calculate it.
            //         // Currently, hardcoded it for migration.
            //         // in BlockService.ts, the logic is also related to here.
            //         if (StatApp.isEVM) {
            //             // CONST.GAS_LIMIT_PROPORTION.evm , this factor is used when querying block list, not here.
            //             block.gasLimit = BigInt(60_000_000);
            //         } else {
            //             // 60 * 0.9 = 54
            //             block.gasLimit = BigInt(54_000_000);// * BigInt(100 * CONST.GAS_LIMIT_PROPORTION.core) / BigInt(100);
            //         }
            //     }
            //     block.gasUsed = sumGasLimit;
            // }
            pos && (block.avgGasPrice = sumGasPrice / BigInt(pos))

            block.burntGasFee = sumBurntGasFee
            block.baseFee = BigInt(block?.baseFeePerGas || 0)
            pos && (block.avgTip = sumTip / BigInt(pos))
            block.txsInType = txsInType
            const blockExt = buildBlockExt(minEpochNumber, block)
            blockExtArr.push(blockExt)
        }
    }
    async save(minEpochNumber: number, preLoadResult: any, veryBegin: number) : Promise<{code:number, message?:string, blockCount?:number, epoch?:number,executedTxnCount?:number}> {
        let metrics = this.metrics;
        let start = Date.now();
        let {
            fullBlock: blockBeanArr, fullTransaction: executedTxArr, addressTransactionIndex: txByAddressArr,
            failedTX: failedTxArr, fullBlockExt: blockExtArr, posRegArr, pqSignature: pqSignatureArr, hasAuthTx,
            dbActionArr,
        } = preLoadResult;
        if (hasAuthTx) {
            saveAuthBlockStub(minEpochNumber, blockBeanArr[0].hash);
        }
        const blockList = blockBeanArr;
        this.batchBlockTx.enqueue(failedTxArr, blockBeanArr, executedTxArr, txByAddressArr,
            blockExtArr, posRegArr, pqSignatureArr, dbActionArr)
        //
        let skip = false;
        const pivotBlock = blockList[blockList.length - 1];
        const blockTime = pivotBlock.createdAt;
        if (this.batchBlockTx.enable && this.batchBlockTx.batchSize < this.batchBlockTx.saveAtSize) {
            skip = true;
            this.previousPivotHash = pivotBlock.hash
        } else {
            ( {
                fullBlock: blockBeanArr, fullTransaction: executedTxArr, addressTransactionIndex: txByAddressArr,
                failedTX: failedTxArr, fullBlockExt: blockExtArr, posRegArr, pqSignatureArr, dbActionArr,
            } = this.batchBlockTx );
        }
        //
        await ( skip ? Promise.resolve() : FullBlock.sequelize.transaction(async (dbTx) => {
            await Promise.all([
                FailedTx.bulkCreate(failedTxArr, {transaction: dbTx, ignoreDuplicates: true}),
                FullBlock.bulkCreate(blockBeanArr, {transaction: dbTx}).then(()=>metrics.saveBlockTime += Date.now() - start),
	            FullMinerBlock.bulkCreate(blockBeanArr, {transaction: dbTx, ignoreDuplicates: true}),
                FullTransaction.bulkCreate(executedTxArr, {transaction: dbTx}).then(()=>metrics.saveTxTime += Date.now() - start),
                AddressTransactionIndex.bulkCreate(txByAddressArr, {transaction: dbTx, /*ignoreDuplicates: true*/}).then(()=>metrics.saveAddrTxTime += Date.now() - start),
                FullBlockExt.bulkCreate(blockExtArr, {transaction: dbTx}),
                diffCount(KEY_FULL_BLOCK_COUNT, this.batchBlockTx.fullBlock.length, dbTx).then(()=>metrics.diffBlockCntTime += Date.now() - start),
                diffCount(KEY_FULL_TX_COUNT, this.batchBlockTx.fullTransaction.length, dbTx).then(()=>metrics.diffTxCntTime += Date.now() - start),
                PosRegister.bulkCreate(posRegArr, {transaction: dbTx}),
                PQSignature.bulkCreate(pqSignatureArr, {transaction: dbTx, ignoreDuplicates: true}).then(() => undefined),
                Promise.all(dbActionArr.map(a=>(a as IDBAction).save(dbTx))),
            ])
            this.batchBlockTx.reset();
        })).then(async ()=>{
            let now = Date.now()
            metrics.ms += now - veryBegin
            metrics.bulkSaveMs += now - start;
            this.previousPivotHash = pivotBlock.hash
            metrics.executedTxCount += executedTxArr.length
            metrics.addressTxCount += txByAddressArr.length
            metrics.blockCount += blockList.length
            // console.log(`====`, blockList[0])
            const epochPerStat = this.batchBlockTx.enable ? 1000 : 100
            if((minEpochNumber % epochPerStat) === 0) {
                metrics.elapsedMs = now - this.lastReportTime;
                this.lastReportTime = now;
                console.log(`${fmtDtUTC(new Date())} block ${metrics.blockCount
                } tx ${metrics.executedTxCount} (${metrics.addressTxCount}), epoch ${
                    minEpochNumber
                }, time ${blockTime.toISOString()} \n Elapsed ${metrics.elapsedMs} spent ${metrics.ms}ms: rpc ${metrics.pureRpcTime}/${metrics.queryFullNodeTime
                    } build ${metrics.procTime}/${metrics.buildTime}, bulkSaveDB ${metrics.bulkSaveMs} Detail: block ${metrics.saveBlockTime} allTx ${metrics.saveTxTime} addrTx ${metrics.saveAddrTxTime
                    } upBlkCnt ${metrics.diffBlockCntTime} upTxCnt ${metrics.diffTxCntTime}   `)
                this.reporter.write({biz: 'blockSync', epoch:minEpochNumber, epochPerStat, batchSize: this.batchBlockTx.saveAtSize,  ...metrics})
                if ((minEpochNumber % 1000) === 0) {
                    // insert a place holder
                    incDailyAddressCount(blockTime, 0).catch(e=>console.log(`${__filename}`, e));

                    const target = this.latestStateEpoch;
                    const remainTime = (target - minEpochNumber) / epochPerStat * (metrics.ms)
                    const targetTime:Date = new Date(now + remainTime)
                    console.log(`estimate target time ${targetTime.toISOString()}, ${target}, ${remainTime/1000/3600}h`)
                }
                metrics.executedTxCount = metrics.addressTxCount = metrics.blockCount = metrics.ms = 0;
                metrics.queryFullNodeTime = metrics.buildTime = metrics.saveBlockTime = metrics.saveTxTime = metrics.saveAddrTxTime = 0;
                metrics.diffTxCntTime = metrics.diffBlockCntTime = metrics.bulkSaveMs = metrics.pureRpcTime = metrics.procTime = 0
            }
        })
        return {
            code: 0, message:'ok', blockCount: blockList.length,
            epoch: minEpochNumber, executedTxnCount: executedTxArr.length
        };
    }
    public async fillBlockRewardByPos() {
        let prePos = await KV.getNumber(KEY_FILL_BLOCK_REWARD_EPOCH, NaN)
        if (isNaN(prePos)) {
            prePos = 0 // epoch 0 does not have reward.
        }
        console.log(`begin fill block reward at epoch ${prePos+1}`)
        do {
            // console.log(`fill reward A `, new Date().toISOString())
            const fillRet = await this.fillBlockReward(prePos+1).catch(err=>{
                console.log(`fill block reward fail, epoch ${prePos+1}`, err)
                return {code:CODE_CONTINUE, message:'error'}
            })
            // console.log(`fill reward B `, new Date().toISOString())
            if (prePos + 1 % 100 === 0) {
                console.log(`fill block reward at epoch ${prePos + 1} return ${
                    fillRet.code}, ${fillRet.message}`)
            }
            switch (fillRet.code) {
                case CODE_CONTINUE:
                    console.log(`wait filling reward : ${fillRet.message}`)
                    await sleep(5_000)
                    break;
                case CODE_OK:
                    prePos += 1
                    await KV.upsert({value: prePos.toString(), key: KEY_FILL_BLOCK_REWARD_EPOCH})
                    if (prePos % 1000 === 0) {
                        console.log(` Fill block reward to epoch ${prePos}`)
                    }
                    break;
                default:
                    console.log(`fill block reward return invalid result:`, fillRet)
                    break;
            }
        } while (true)
    }
    public async fillBlockReward(epoch: number) : Promise<{code:number, message:string}>{
        while (epoch > this.maxEpochOfBlock) {
            // console.log(`max epoch in full block table is ${this.maxEpochOfBlock}, less than ${epoch}`)
            await sleep(5_000)
            // max function on desc index is very slow.
            this.maxEpochOfBlock = await loadMaxBlockEpoch()
        }
        while (epoch > this.latestConfirmEpoch) {
            if (this.latestConfirmEpoch % 10 == 1) {
                console.log(`not confirmed, want ${epoch} > ${this.latestConfirmEpoch} confirmed.`)
            }
            this.latestConfirmEpoch > 0 && await sleep(5_000)
            this.latestConfirmEpoch = await this.cfx.getEpochNumber('latest_confirmed')
        }
        const reward = await this.cfx.getBlockRewardInfo(epoch).catch(async err=>{
                const msg = `${err}`
                if (msg.includes('expected a numbers with less than largest epoch number.')) {
                    // https://developer.conflux-chain.org/docs/conflux-doc/docs/json_rpc/#the-epoch-number-parameter
                } else if (msg.includes('Invalid parameters: epoch')){
                    // come on !
                } else {
                    console.log(`fillBlockReward get reward info fail at epoch ${epoch}: ${msg}`)
                }
                return [];
            }).then(res=>{
                // console.log(`get reward info `, new Date().toISOString())
                return res || [];
            })
        if ((reward||[]).length === 0) {
            return {code: CODE_CONTINUE, message:`Reward not ready,  epoch ${epoch} 0x${epoch.toString(16)} , ${this.latestConfirmEpoch} confirmed.`}
        }

        const blockStatArray = [];
        return FullBlock.sequelize.transaction(async (dbTx)=>{
            const tx = []
            reward.forEach(r=>{
                tx.push(
                    FullBlock.update(
                        {totalReward: r["totalReward"], txFee: r.txFee},
                        {where: {epoch, hash: r["blockHash"]}, limit: 1, transaction: dbTx})
                        .then(([updated]) => updated)
                )
                blockStatArray.push({hash: r["blockHash"], totalReward: r["totalReward"], txFee: r.txFee});
            })
            const updatedArr = await Promise.all(tx)
            // const allModified = updatedArr.reduce((a,b)=>a+b)
        }).then(()=>{
            return {code: CODE_OK, message: 'ok'}
        })
    }
    // fix executed txn count and avg gas price, they are missed or in-correct once.
    public static async fixProps(epochLeft, epochRight) : Promise<number>{
        const sqlCount = `select epoch, count(*) as executedTxnCount, avg(gasPrice) as avgGasPrice, blockPosition as position
            from full_tx where epoch between ? and ?
            group by epoch, blockPosition;`
        const list:any[] = await FullTransaction.sequelize.query(sqlCount, {
            type: QueryTypes.SELECT, replacements: [epochLeft, epochRight]
        })
        if (list.length === 0) {
            return 0
        }

        // const sqlUpdate = `update full_block set executedTxnCount = ?, avgGasPrice = ?
        //     where epoch = ? and position = ?`
        // There is no way to update multiple records by different conditions,
        // so, take the tricky of insert on duplicate key update.
        // fill props for non-null field to match schema
        const dummyDt = new Date()
        list.forEach(r=>{
            r.createdAt = dummyDt; r.minerId=0; r.pivot=false;r.txnCount=0;r.difficulty=0;
        })
        const updated = await FullBlock.bulkCreate(list,{
            updateOnDuplicate:['executedTxnCount', 'avgGasPrice'],
            // benchmark: true, logging: console.log
        });
        return updated.length
    }
    public static async fillPropsBatch(batchSize:number = 100) : Promise<number> {
        let prePos = await KV.getNumber(KEY_FILL_BLOCK_PROPS_EPOCH, NaN)
        if (isNaN(prePos)) {
            prePos = -1
        }
        const left = prePos + 1
        const right = prePos + batchSize
        let updated = 0
        return this.fixProps(left, right).then(updated0=> {
            updated = updated0
            return KV.upsert({key: KEY_FILL_BLOCK_PROPS_EPOCH, value: right.toString()}, {})
        }).then(()=>{
            process.stdout.write(`\r${new Date().toISOString()} fillPropsAfterConfirmedByConfig, epoch [${left}, ${right}] updated ${updated}`)
            return updated
        }).catch(err=>{
            console.log(`${new Date().toISOString()} fillPropsAfterConfirmedByConfig, error:`, err)
            return 0
        })
    }
}

export async function loadBlocksByEpoch(no: number, dbTx:Transaction) {
    return FullBlock.findAll({
        attributes: ["epoch", "hash", "position", "createdAt"],
        where: {epoch: no}, raw: true,
        order:[["position", "asc"]],
        transaction: dbTx,
    })
}
export async function loadTxsByEpoch(no: number, dbTx:Transaction) {
    return FullTransaction.findAll({
        attributes: ["epoch","hash","blockPosition", "txPosition"],
        where: {epoch: no}, raw: true,
        order: [["blockPosition", "asc"], ["txPosition", "asc"]],
        transaction: dbTx,
    })
}

/*
SELECT TABLE_SCHEMA,TABLE_NAME,PARTITION_NAME,PARTITION_METHOD,PARTITION_EXPRESSION,PARTITION_DESCRIPTION,TABLE_ROWS,CREATE_TIME,UPDATE_TIME
       FROM INFORMATION_SCHEMA.PARTITIONS
       WHERE PARTITION_NAME is not null;

ALTER TABLE full_block DROP PARTITION pm;
alter table full_block add partition (partition p4 values less than (40000000));
alter table full_block add partition (partition p5 values less than (50000000));
alter table full_block add partition (partition p6 values less than (60000000));
alter table full_block add partition (partition p7 values less than (70000000));
alter table full_block add partition (partition p8 values less than (80000000));
alter table full_block add partition (partition p8 values less than (61467868));

ALTER TABLE full_tx DROP PARTITION pm;
alter table full_tx add partition (partition p4 values less than (40000000));
alter table full_tx add partition (partition p5 values less than (50000000));
alter table full_tx add partition (partition p6 values less than (60000000));
alter table full_tx add partition (partition p7 values less than (70000000));
alter table full_tx add partition (partition p8 values less than (80000000));

alter table full_block add column `executedTxnCount` bigint unsigned null  default null;

https://dev.mysql.com/doc/refman/5.7/en/partitioning-limitations-locking.html
ALTER TABLE ... TRUNCATE PARTITION prunes locks; only the partitions to be emptied are locked.

select count(*) from block_row_mark;
select * from block_row_mark order by id desc limit 10;
select * from tx_row_mark order by id desc limit 10;
select count(*) from full_block where epoch > ;
select * from daily_token order by transferCount desc limit 10;
 */
