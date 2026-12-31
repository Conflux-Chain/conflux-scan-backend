import {getApiService} from "../ApiServer";
import {fixIconUrl} from "./OpenAccountService";
import {fmtAddr, StatApp} from "../../stat/StatApp";
import {format} from "js-conflux-sdk";
import {
    checkPresent,
    mustBeAddressArrayParamIfPresent,
    mustBeAddressParamIfPresent,
    mustBeEnumParamArrayIfPresent,
    mustBeEnumParamIfPresent,
    mustBeHashArrayParamIfPresent,
    mustBeIntParamIfPresent,
    splitFullyQualifiedName
} from "../../stat/service/common/utils";
import {setBody} from "../router/middleware";
import {FullTransaction} from "../../stat/model/FullBlock";
import {QueryTypes} from "sequelize";
import {VerificationJob, VerifyInput} from "../../stat/service/ContractQuery";
import {formatToBase32} from "../../stat/model/HexMap";
import {paginateCore} from "../../stat/router/ParamChecker";
import {Errors} from "../../stat/service/common/LogicError";
import {SignatureType} from "../../stat/model/ContractInfo";

const lodash = require('lodash');
const util = require('util');
const NodeCache = require( "node-cache" );

const MSG_IMPL_NO_MATCH = "A corresponding implementation contract was unfortunately not detected for the proxy address";
const MSG_IMPL_MATCH = "The proxy's (%s) implementation contract is found at %s and is successfully updated";
const DATA_NOT_VERIFIED = [{"SourceCode":"","ABI":"Contract source code not verified","ContractName":"","CompilerVersion":"","CompilerType":"","OptimizationUsed":"","Runs":"","ConstructorArguments":"","EVMVersion":"Default","Library":"","ContractFileName":"","LicenseType":"Unknown","Proxy":"0","Implementation":"","SwarmSource":"","SimilarMatch":""}]

const addressInfoCache = new NodeCache()
const addressInfoTTL = 60 * 10; //
export async function polishContract(page) {
    const cachedMap = {}
    const contract = new Set<string>();
    function add(row, key) {
        const address = row[key];
        const cacheInfo = address ? addressInfoCache.get(address) : false;
        if (cacheInfo) {
            cachedMap[address] = cacheInfo;
            return;
        }
        // addresses in e space are mixed types.
        contract.add(address);
    }
    page?.list?.forEach(row=>{
        add(row, 'from')
        add(row, 'to')
        add(row, 'contract')
        if (StatApp.isEVM) {
            row.from = row.from ? format.hexAddress(row.from) : row.from;
            row.to = row.to ? format.hexAddress(row.to) : row.to;
            row.address = row.address ? format.hexAddress(row.address) : row.address;
            row.contract = row.contract ? format.hexAddress(row.contract) : row.contract;
            row.contractAddress = row.contractAddress ? format.hexAddress(row.contractAddress) : '';
        }
    })

    const accountBasic = contract.size ? await getApiService().accountQuery.listPatchInfo([...contract])
        : {map: {}};
    page.addressInfo = accountBasic.map;
    Object.keys(page.addressInfo).forEach(k=>{
        const contract = page.addressInfo[k]?.contract || {}
        const token = page.addressInfo[k]?.token || {}

        if (token.tokenType) {
            token.tokenType = (!StatApp.isEVM) ? token.tokenType.replace('ERC', 'CRC') : token.tokenType;
        }
        fixIconUrl(token, 'address')

        addressInfoCache.set(k, page.addressInfo[k], addressInfoTTL);

        delete page.addressInfo[k]?.contract?.address;
        delete page.addressInfo[k]?.contract?.isVirtual;
        delete page.addressInfo[k]?.token?.address;
        (!contract.name) && delete page.addressInfo[k]?.contract?.name;
        (!token.website) && delete page.addressInfo[k]?.token?.website;
    })
    page.addressInfo = {...cachedMap, ...page.addressInfo};
    if (StatApp.isEVM) {
        Object.keys(page.addressInfo).forEach(k => {
            page.addressInfo[format.hexAddress(k)] = page.addressInfo[k];
            delete page.addressInfo[k];
        });
    }
}

export async function getABI(ctx) {
    mustBeAddressParamIfPresent(ctx.request.query, StatApp.networkId, StatApp.isEVM, 'address');
    const {address} = ctx.request.query;
    checkPresent({address}, ['address']);

    const contract = await getApiService().contractQuery.queryVerify(address, true)
    if(!contract){
        setBody(ctx, `Contract source code not verified`, 1, 'NOTOK' );
        return;
    }

    setBody(ctx, contract.abi)
}

export async function getSourceCode(ctx) {
    mustBeAddressParamIfPresent(ctx.request.query, StatApp.networkId, StatApp.isEVM, 'address');
    const {address} = ctx.request.query;
    checkPresent({address}, ['address']);

    const contract = await getApiService().contractQuery.queryVerify(address, true)
    if(!contract){
        setBody(ctx, DATA_NOT_VERIFIED, 0 );
        return;
    }

    let impl = ''
    if (contract.implementation) {
        impl = StatApp.isEVM ? format.hexAddress(contract.implementation) : contract.implementation;
    }

    let sourceCode = contract.sourceCode
    const isJson = contract.codeFormat ? contract.codeFormat.endsWith('(Json)') : sourceCode?.startsWith('{');
    if (isJson && sourceCode && !sourceCode.startsWith('{{')) {
        sourceCode = `{${sourceCode}}`
    }

    const {contractPath, contractName} = splitFullyQualifiedName(contract.name);

    const contractItem = lodash.defaults({}, {
        SourceCode: sourceCode,
        ContractName: contractName,
        ABI: contract.abi,
        CompilerVersion: contract.version,
        EVMVersion: contract.evmVersion,
        OptimizationUsed: contract.optimization,
        Runs: contract?.runs?.toString(), // return string for openapi
        Library: "",
        ContractFileName: contractPath,
        LicenseType: contract.license,
        ConstructorArguments: contract.constructorArgs,
        Proxy: contract.proxy ? '1' : '0',
        Implementation: impl,
        SwarmSource: "",
        SimilarMatch: StatApp.networkId === contract.similarMatchChainId ? fmtAddr(contract.similarMatchAddress, StatApp.networkId) : "",
    });

    setBody(ctx, [contractItem])
}

const MAX_CONTRACTS = 5;
export async function getContractCreation(ctx) {
    mustBeAddressArrayParamIfPresent(ctx.request.query, StatApp.networkId, StatApp.isEVM, 'contractaddresses');
    const { contractaddresses } = ctx.request.query;
    checkPresent({contractaddresses}, ['contractaddresses']);
    if(contractaddresses.length > MAX_CONTRACTS){
        setBody(ctx, null, 1, `Contract addresses up to ${MAX_CONTRACTS} at a time`);
        return
    }

    const contractCreations = []
    for (let addr of contractaddresses) {
        const trace: any = await getApiService().traceCreateQuery.query(format.hexAddress(addr));
        if(trace.msg) {
            console.log(`No trace create found for contract ${addr}`)
            continue
        }

        const txHash = trace.transactionHash
        const contractCreated = await FullTransaction.sequelize.query(`
            select h.hex as address from full_tx t  
            join hex40 h on t.contractCreatedId = h.id 
            where t.hash = ?
        `, {
            type: QueryTypes.SELECT,
            replacements: [txHash]
        }).then((list: any[]) => (list?.length ? `0x${list[0].address}` : null))

        let creationBytecode: string
        if(contractCreated && format.hexAddress(contractCreated) === format.hexAddress(addr)) {
            const transaction = await getApiService().cfx.getTransactionByHash(txHash)
            creationBytecode = transaction.data
        } else {
            const traces: any[] = await getApiService().cfx.traceTransaction(txHash);
            const stack = []
            for (const trace of traces) {
                if(trace.type === 'create') {
                    stack.push(trace)
                }
                if(trace.type === 'create_result') {
                    if(format.hexAddress(trace.action.addr) === format.hexAddress(addr)) {
                        const createTrace = stack.pop()
                        creationBytecode = createTrace.action.init
                        break
                    } else{
                        stack.pop()
                    }
                }
            }
        }

        const contractAddress = StatApp.isEVM ? format.hexAddress(addr) : format.address(addr, StatApp.networkId)
        const contractCreator = StatApp.isEVM ? trace.from : format.address(trace.from, StatApp.networkId)
        const contractFactory = StatApp.isEVM ? trace.contractFactory :
            (trace.contractFactory ? format.address(trace.contractFactory, StatApp.networkId) : trace.contractFactory)
        contractCreations.push({
            contractAddress,
            contractCreator,
            txHash,
            blockNumber: trace.epochNumber,
            timestamp: trace.timestamp,
            contractFactory,
            creationBytecode,
        })
    }

    setBody(ctx, contractCreations)
}

export async function verifySourcecode(ctx) {
    const body = ctx.request.body;

    const libraries = (params: any, count: number = 10) => {
        const result: any = {};
        for (let i = 1; i <= count; i++) {
            result[`libraryName${i}`] = params[`libraryname${i}`];
            result[`libraryAddress${i}`] = params[`libraryaddress${i}`];
        }
        return result;
    }

    const input: VerifyInput = {
        contractAddress: body.contractaddress,
        sourceCode: body.sourceCode,
        codeFormat: body.codeformat,
        fullQualifiedName: body.contractname,
        compilerVersion: body.compilerversion,
        optimizationUsed: body.optimizationUsed,
        runs: body.runs,
        constructorArguments: body.constructorArguements || body.constructorArguments,
        evmVersion: body.evmversion,
        licenseType: body.licenseType,
        ...libraries(body),
    }

    try {
        const submit: any = await getApiService().contractQuery.verify(input)

        setBody(
            ctx,
            submit.message ? submit.message : submit.verificationId,
            submit.message ? 1 : 0,
            submit.message ? 'NOTOK' : 'OK'
        );
    } catch (error) {
        const remoteDetails = error?.remoteRespText
            ? `${error.toString()}, remoteUrl: '${error?.remoteUrl || ''}', remoteRespText: '${error.remoteRespText}'`
            : error.toString();
        console.log(
            `verifySourcecode failed, contract ${input.contractAddress}, remoteUrl ${error?.remoteUrl || 'unknown'}`,
            error,
        );
        setBody(ctx, undefined, 500, remoteDetails);
    }
}

export async function checkVerifyStatus(ctx) {
    const {guid} = ctx.request.query;
    checkPresent({guid}, ['guid']);

    const job: VerificationJob = await getApiService().contractQuery.checkVerification(guid)
    if(!job){
        setBody(ctx, undefined, 1, `verify with GUID ${guid} not found` );
        return;
    }

    if(!job.isJobCompleted) {
        setBody(ctx, 'Pending in queue', 1, 'NOTOK');
        return;
    }

    if(job?.error) {
        const e = job.error
        const data = e?.message ? `${e.customCode}:${e.message}` : `${e.customCode}`
        setBody(ctx, data, 1, 'NOTOK');
        return;
    }

    setBody(ctx, 'Pass - Verified');
}

export async function verifyProxyContract(ctx) {
    const {address, expectedimplementation} = ctx.request.query;
    checkPresent({address}, ['address']);

    const options = {address, expectedImpl: expectedimplementation};
    const submitResp = await getApiService().contractQuery.submitVerifyProxy(options);

    setBody(ctx, submitResp.guid);
}

export async function checkProxyVerification(ctx) {
    const {guid} = ctx.request.query;
    checkPresent({guid}, ['guid']);

    try{
        const verify = await getApiService().contractQuery.checkVerifyProxy({guid});
        if(!verify){
            setBody(ctx, undefined, 1, `verify with GUID ${guid} not found` );
            return;
        }
        if(!verify.proxy || (verify.expectedImpl && formatToBase32(verify.implementation) !== verify.expectedImpl)){
            setBody(ctx, MSG_IMPL_NO_MATCH, 1, 'NOTOK');
            return;
        }

        const proxy = StatApp.isEVM ? format.hexAddress(verify.base32) : verify.base32;
        const impl = StatApp.isEVM ? format.hexAddress(verify.implementation) : verify.implementation;
        setBody(ctx, util.format(MSG_IMPL_MATCH, proxy, impl));
    } catch (e){
        setBody(ctx, e.message, 1, 'NOTOK');
    }
}

export async function listVerifiedContracts(ctx) {
    mustBeEnumParamIfPresent(ctx.request.query, 'sort', ['asc', 'desc', 'ASC', 'DESC'])
    mustBeIntParamIfPresent(ctx.request.query, 'cursor', 'limit', 'minTimestamp','maxTimestamp');

    const {sort, cursor, minTimestamp, maxTimestamp} = ctx.request.query;
    const {limit} = paginateCore(ctx.request.query);

    const data = await getApiService().contractQuery.listVerifyByCursor({
        sort, cursor, limit, minTimestamp, maxTimestamp
    });

    setBody(ctx, data)
}

const LIST_LIMIT = 5_000;

export async function listVerifiedContractsLatest(ctx) {
    mustBeEnumParamIfPresent(ctx.request.query, 'compiler', ['solc', 'vyper']);
    mustBeEnumParamIfPresent(ctx.request.query, 'sortField', ['verified_time', 'txn_volume']);
    mustBeEnumParamIfPresent(ctx.request.query, 'sort', ['asc', 'desc', 'ASC', 'DESC']);
    mustBeEnumParamIfPresent(ctx.request.query, 'hasNametag', ['false', 'true']);
    mustBeAddressParamIfPresent(ctx.request.query, StatApp.networkId, StatApp.isEVM, 'contractAddress', 'deployerAddress');
    mustBeIntParamIfPresent(ctx.request.query, 'licenseType', 'startBlock', 'endBlock', 'minEpochNumber', 'maxEpochNumber',
        'minTimestamp', 'maxTimestamp', 'skip', 'limit');

    const {
        compiler, contractName, compilerVersion, licenseType,
        contractAddress, deployerAddress, startBlock, endBlock, minEpochNumber, maxEpochNumber, minTimestamp, maxTimestamp,
        hasNametag, sortField, sort,
    } = ctx.request.query;
    const {skip, limit} = paginateCore(ctx.request.query, {skipMax: LIST_LIMIT});

    const startEpoch = StatApp.isEVM ? startBlock : minEpochNumber;
    const endEpoch = StatApp.isEVM ? endBlock : maxEpochNumber;

    const data = await getApiService().contractQuery.listVerifyByFilter(lodash.omitBy({
        compiler, contractName, compilerVersion, licenseType,
        contractAddress, deployerAddress, startEpoch, endEpoch, minTimestamp, maxTimestamp,
        hasNametag, sortField, sort, skip, limit
    }, lodash.isNil));

    setBody(ctx, {...data, listLimit: LIST_LIMIT});
}

const MAX_HASHES = 100;

export async function batchGetSignaturesByHashes(ctx) {
    mustBeHashArrayParamIfPresent(ctx.request.query, 10, "function", "error");
    mustBeHashArrayParamIfPresent(ctx.request.query, 66, "event")
    const {function: funcHashes, error: errHashes, event: evtHashes} = ctx.request.query;

    if (funcHashes.length > MAX_HASHES || errHashes.length > MAX_HASHES || evtHashes.length > MAX_HASHES) {
        setBody(ctx, null, 1, `The max size of hashes per type is ${MAX_HASHES}`);
        return
    }

    const data = await getApiService().contractQuery.batchGetSignaturesByHashes(funcHashes, errHashes, evtHashes);

    setBody(ctx, data);
}

export async function batchGetSignaturesByName(ctx) {
    mustBeEnumParamArrayIfPresent(ctx.request.query, 'type', [
        SignatureType.Function,
        SignatureType.Error,
        SignatureType.Event
    ]);

    const {signature: name = "", type: types} = ctx.request.query;
    if (!/^[a-zA-Z0-9$_()[\],*?]+$/.test(name)) {
        throw new Errors.ParameterError(`Invalid search pattern '${name}'. Query must be a valid signature name but may include '*' and '?' wildcards.`);
    }

    const data = await getApiService().contractQuery.batchGetSignaturesByName(name, types);

    setBody(ctx, data);
}
