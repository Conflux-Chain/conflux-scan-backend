import {timingSafeEqual} from "crypto";
import * as Koa from "koa";

const swStats = require('swagger-stats');
const e2k = require('express-to-koa');

export function getSwaggerStatsCredentials() {
    const {SWAGGER_STATS_USERNAME: username, SWAGGER_STATS_PASSWORD: password} = process.env;
    if (!username?.trim() || username.includes(':') || !password?.trim()) return;
    return {username, password};
}

function onAuthenticate(_req: unknown, username: string, password: string): boolean {
    const credentials = getSwaggerStatsCredentials();
    if (!credentials || credentials.username !== username) return false;
    const expected = Buffer.from(credentials.password);
    const actual = Buffer.from(password);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

interface StatsOptions {
    uriPath: string;
    hostname: string;
    basePath: string;
    swaggerSpec: Record<string, unknown>;
}

export function swaggerStatsMiddleware({uriPath, hostname, basePath, swaggerSpec}: StatsOptions): Koa.Middleware {
    // swagger-stats also prepends basePath to the login cookie's path.
    if (basePath && basePath !== '/') {
        const paths = Object.entries(swaggerSpec.paths).map(([path, item]) => [basePath + path, item]);
        swaggerSpec = {...swaggerSpec, paths: Object.fromEntries(paths)};
    }
    const stats = e2k(swStats.getMiddleware({
        uriPath, hostname, swaggerSpec, authentication: true, onAuthenticate,
    }));
    return (ctx, next) => {
        if (ctx.path === uriPath) return ctx.redirect(uriPath + '/');
        if (ctx.path.startsWith(uriPath + '/')) {
            ctx.set('Cache-Control', 'no-store');
            const session = ctx.cookies.get('sws-session-id');
            if (session && (!/^[0-9a-f-]{36}$/i.test(session) || !getSwaggerStatsCredentials())) {
                ctx.status = 403;
                return;
            }
        }
        return stats(ctx, next);
    };
}
