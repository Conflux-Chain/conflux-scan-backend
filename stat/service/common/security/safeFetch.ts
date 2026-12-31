import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import {Address4, Address6} from 'ip-address';
import {URL} from 'url';
import axios, {AxiosResponse} from 'axios';

export interface SafeFetchOptions {
    timeoutMs?: number;
    maxBytes?: number;
    allowedHosts?: string[];
}

const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_SAFE_FETCH_MAX_BYTES = 1024 * 1024; // 1MB

function isPublicAddress(ip: string): boolean {
    switch (net.isIP(ip)) {
        case 4: return new Address4(ip).isGlobal();
        case 6: return new Address6(ip).isGlobal();
        default: return false;
    }
}

async function resolvePublicAddresses(hostname: string): Promise<string[]> {
    const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
    const addresses = net.isIP(host)
        ? [host]
        : (await dns.promises.lookup(host, {all: true, verbatim: true})).map(record => record.address);

    if (!addresses.length || !addresses.every(isPublicAddress)) {
        throw new Error('expected public host addresses');
    }
    return addresses;
}

function assertAllowedProtocol(protocol: string): void {
    if (protocol !== 'http:' && protocol !== 'https:') {
        throw new Error(`unsupported protocol: ${protocol}`);
    }
}

function assertAllowedHost(hostname: string, allowedHosts?: string[]): void {
    if (!allowedHosts || allowedHosts.length === 0) {
        return;
    }

    const normalized = hostname.toLowerCase();
    const ok = allowedHosts.some(item => item.toLowerCase() === normalized);
    if (!ok) {
        throw new Error(`host is not allowlisted: ${hostname}`);
    }
}

async function validateFetchTarget(rawUrl: string, options: SafeFetchOptions = {}) {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error('invalid url');
    }

    assertAllowedProtocol(parsed.protocol);

    if (!parsed.hostname) {
        throw new Error('hostname is empty');
    }

    assertAllowedHost(parsed.hostname, options.allowedHosts);

    const addresses = await resolvePublicAddresses(parsed.hostname);

    return {finalUrl: parsed.toString(), hostname: parsed.hostname, addresses};
}

export async function validateFetchUrl(rawUrl: string, options: SafeFetchOptions = {}): Promise<string> {
    return (await validateFetchTarget(rawUrl, options)).finalUrl;
}

function createPinnedLookup(expectedHostname: string, addresses: string[]) {
    return (hostname: string, lookupOptions: any, callback: Function) => {
        if (hostname.toLowerCase() !== expectedHostname.toLowerCase()) {
            callback(new Error(`unexpected lookup hostname: ${hostname}`));
            return;
        }

        const family = typeof lookupOptions === 'number' ? lookupOptions : lookupOptions?.family;
        const candidates = family ? addresses.filter(address => net.isIP(address) === family) : addresses;
        if (!candidates.length) {
            callback(new Error(`no validated address for address family ${family}`));
            return;
        }
        if (lookupOptions?.all) {
            callback(null, candidates.map(address => ({address, family: net.isIP(address)})));
            return;
        }
        callback(null, candidates[0], net.isIP(candidates[0]));
    };
}

export async function safeFetch(
    rawUrl: string,
    options: SafeFetchOptions = {}
) {
    const {finalUrl, hostname, addresses} = await validateFetchTarget(rawUrl, options);
    const lookup = createPinnedLookup(hostname, addresses);

    const response: AxiosResponse<string> = await axios.get(finalUrl, {
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        responseType: 'text',
        maxRedirects: 0, // critical: do not follow redirects
        maxContentLength: options.maxBytes ?? DEFAULT_SAFE_FETCH_MAX_BYTES,
        maxBodyLength: options.maxBytes ?? DEFAULT_SAFE_FETCH_MAX_BYTES,
        httpAgent: new http.Agent({lookup} as any),
        httpsAgent: new https.Agent({lookup} as any),
        proxy: false,
    });

    return response.data;
}
