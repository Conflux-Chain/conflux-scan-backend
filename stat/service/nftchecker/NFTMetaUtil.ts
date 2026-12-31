import {Errors} from "../common/LogicError";
import {abi} from "../abi/Crc1155Core";
import {IPFSGatewaySync} from "../IPFSGatewaySync";
import {DEFAULT_SAFE_FETCH_MAX_BYTES, safeFetch} from "../common/security/safeFetch";
import {fmtAddr, StatApp} from "../../StatApp";
import {CONST} from "../common/constant";

export async function getNFTMeta(cfx, address, tokenId, userGateway, method) {
    const rawURI = await getTokenURI(cfx, address, tokenId, method);
    const gatewayURI = normalizeIpfsURI(rawURI, userGateway);
    const rawMeta = await getMetadataByURI(gatewayURI, rawURI);

    let meta;
    try {
        meta = typeof rawMeta === "object" ? rawMeta : JSON.parse(rawMeta);
    } catch {
        throw new Errors.ParseNFTMetadataError('Invalid NFT metadata JSON');
    }

    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        throw new Errors.MetadataPropertyError('Expected an NFT metadata object');
    }
    if (!LEGACY_NFT_NAMES[address] && !LEGACY_NFT_IMAGES[address]) {
        assertRequiredMetadataFields(meta);
    }

    return {
        rawURI,
        gatewayURI,
        meta,
    }
}

async function getTokenURI(cfx, address, tokenId, method) {
    try {
        const contract = cfx.Contract({address, abi});
        const tokenURI = await contract[method](tokenId);
        return tokenURI.replace('{id}', tokenId.toString(16).padStart(64, '0'));
    } catch {
        throw new Errors.CallNFTContractError('Unable to read NFT token URI from contract');
    }
}

export function normalizeIpfsURI(rawURI: string, userGateway: string): string {
    if (typeof rawURI !== 'string') {
        throw new Errors.QueryNFTMetadataError(`invalid metadata uri: expected string, got ${typeof rawURI}`);
    }
    if (!rawURI) {
        throw new Errors.QueryNFTMetadataError('invalid metadata uri: empty value');
    }

    const trimmed = rawURI.trim();

    if (!trimmed) {
        throw new Errors.QueryNFTMetadataError('invalid metadata uri: blank value');
    }

    if (trimmed.startsWith('ipfs://')) {
        const gateway = IPFSGatewaySync.tmplFromGateway(userGateway) || IPFSGatewaySync.fastest || "https://ipfs.io";
        const path = trimmed
            .slice('ipfs://'.length)
            .replace(/^ipfs\//, '');
        return `${gateway.replace(/\/+$/, '')}/ipfs/${path}`;
    }

    return trimmed;
}

async function getMetadataByURI(tokenURI: string, rawURI: string) {
    if (tokenURI.startsWith('{')) {
        if (Buffer.byteLength(rawURI, 'utf8') > DEFAULT_SAFE_FETCH_MAX_BYTES) {
            throw new Errors.QueryNFTMetadataError('Inline NFT metadata exceeds size limit');
        }
        return tokenURI;
    }
    try {
        if (tokenURI.startsWith('data:application/json;base64')) {
            const encoded = tokenURI.substring(29);
            const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
            const estimatedBytes = Math.floor(encoded.length * 3 / 4) - padding;
            if (estimatedBytes > DEFAULT_SAFE_FETCH_MAX_BYTES) {
                throw new Error('inline metadata exceeds size limit');
            }
            const decoded = Buffer.from(encoded, 'base64');
            if (decoded.byteLength > DEFAULT_SAFE_FETCH_MAX_BYTES) {
                throw new Error('inline metadata exceeds size limit');
            }
            return decoded.toString();
        }

        return await safeFetch(tokenURI);
    } catch {
        throw new Errors.QueryNFTMetadataError('Unable to retrieve NFT metadata');
    }
}

function assertRequiredMetadataFields(meta: any): void {
    if (!meta.image && !meta.image_data)
        throw new Errors.MetadataPropertyError("invalid nft metadata, missing field image");
    if (!meta.name)
        throw new Errors.MetadataPropertyError("invalid nft metadata, missing field name");
}

export function replaceMetaAttributes(address, meta) {
    const addr = fmtAddr(address, StatApp.networkId);

    const nfts = CONST.SWAPPI_NFT_POSITION_LIST[StatApp.networkId];
    if (!nfts?.length || !nfts.includes(addr)) {
        return;
    }

    for (const [search, replace] of Object.entries(CONST.SWAPPI_NFT_POSITION_NAME_REPLACES)) {
        const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
        if (meta?.name) {
            meta.name = meta.name.replace(regex, replace);
        }
        if (meta?.description) {
            meta.description = meta.description.replace(regex, replace);
        }
    }
}

export function isDynamicNFT(meta: any): boolean {
    return meta.dynamic === true || meta.mutable === true;
}   

export const LEGACY_NFTS = {
    'cfx:ach7c9fr2skv5fft98cygac0g93999z1refedecnn1': {
        imageName: {
            zh: '守护者勋章',
            en: 'Guardian',
        },
        imageUri: 'https://cdn.image.htlm8.top/guardian/nft.png'
    },
}

export const LEGACY_NFT_URIS = {
    'cfx:accfeg3rcm430khhbz09r4t38aswm5u9dezucjxjcf': "uris",
    'cfx:acc370g3s6d56ndcp8t6gyc657rhtp0fz6ytc8j9d2': "uris",
}

export const LEGACY_NFT_NAMES = {
    'cfx:acc370g3s6d56ndcp8t6gyc657rhtp0fz6ytc8j9d2': (meta) => {
        const index = meta.url.split('_')[0];
        switch (index) {
            case '001':
                return {
                    en: 'ConFiActor',
                    zh: '明星烤仔',
                }
            case  '002':
                return {
                    en: 'ConFi & ConKi',
                    zh: '烤仔与烤喵',
                }
            case '003':
                return {
                    en: 'ConFiAngel',
                    zh: '天使烤仔',
                }
            case '004':
                return {
                    en: 'ConFiDemon',
                    zh: '恶魔烤仔',
                }
            case '005':
                return {
                    en: 'ConFiMiner',
                    zh: '矿工烤仔',
                }
            case '006':
                return {
                    en: 'ConFiMouse',
                    zh: '金鼠烤仔',
                }
            case '007':
                return {
                    en: 'ConFiPhD',
                    zh: '博士烤仔',
                }
            case '008':
                return {
                    en: 'ConFiRapper',
                    zh: '嘻哈烤仔',
                }
            default:
                throw new Error("NFT name not found")
        }
    },
}

export const LEGACY_NFT_IMAGES = {
    'cfx:acc370g3s6d56ndcp8t6gyc657rhtp0fz6ytc8j9d2': (meta) => {
        return 'http://cdn.tspace.online/image/finish/' + meta.url
    },
}
