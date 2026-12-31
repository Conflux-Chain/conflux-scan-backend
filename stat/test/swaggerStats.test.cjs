const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const test = require('node:test');
const Koa = require('koa');
const {addSwaggerDoc, initSwaggerStatsOnce} = require('../../scan-api/router/middleware');
const {addSwagger} = require('../../open-api/router/middleware');
const {fetchSwaggerMetrics} = require('../monitor/swaggerMetrics');

const username = randomUUID();
const password = randomUUID();
function basic(user, pass) {
    return {authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64')};
}

async function checkAccess(t, app, prefix, path) {
    app.use(ctx => { ctx.body = 'business'; });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const {port} = server.address();
    const origin = 'http://127.0.0.1:' + port;
    const get = (suffix, headers) => fetch(origin + path + suffix, {headers, signal: AbortSignal.timeout(5000)});

    assert.equal(await (await fetch(origin + prefix + '/version')).text(), 'business');
    assert.equal((await fetch(origin + prefix + '/doc')).status, 200);
    const auth = basic(username, password);
    for (const suffix of ['/stats?fields=timeline', '/metrics']) {
        for (const headers of [undefined, basic(username, randomUUID()), basic(randomUUID(), password)]) {
            assert.equal((await get(suffix, headers)).status, 403, path + suffix);
        }
    }
    delete process.env.SWAGGER_STATS_PASSWORD;
    assert.equal((await get('/stats', basic(username, ''))).status, 403);
    process.env.SWAGGER_STATS_PASSWORD = password;
    delete process.env.SWAGGER_STATS_USERNAME;
    assert.equal((await get('/metrics', basic('', password))).status, 403);
    process.env.SWAGGER_STATS_USERNAME = username;

    const page = await get('');
    assert.equal(page.url, origin + path + '/');
    assert.match(await page.text(), /<title>swagger-stats<\/title>/);
    const login = await get('/stats?fields=apidefs', auth);
    assert.equal(login.status, 200);
    if (prefix === '/open') {
        const {apidefs} = await login.json();
        assert.ok(apidefs['/open/version']);
        const spec = await (await fetch(origin + '/open/spec')).json();
        assert.ok(spec.paths['/version']);
    }
    const cookie = login.headers.get('set-cookie');
    assert.equal(cookie?.match(/path=([^;]+)/i)?.[1], path);
    const session = {cookie: cookie.split(';')[0]};
    const refresh = await get('/stats?fields=timeline', session);
    assert.equal(refresh.status, 200);
    const {timeline} = await refresh.json();
    assert.ok(timeline.data[timeline.settings.bucket_current]);
    const metrics = await get('/metrics', auth);
    assert.equal(metrics.status, 200);
    assert.match(await metrics.text(), /# HELP/);
    const result = await fetchSwaggerMetrics(port, path.slice(1));
    assert.ok(Number.isFinite(result.qps));
    delete process.env.SWAGGER_STATS_PASSWORD;
    assert.equal((await get('/stats', session)).status, 403);
    await assert.rejects(fetchSwaggerMetrics(port, path.slice(1)), /not configured/);
    process.env.SWAGGER_STATS_PASSWORD = password;
}

for (const service of ['Scan and Stat', 'OpenAPI']) {
    test(service + ' requires Swagger Stats credentials and supports browser refresh', async t => {
        process.env.SWAGGER_STATS_USERNAME = username;
        process.env.SWAGGER_STATS_PASSWORD = password;
        t.after(() => {
            require('swagger-stats').stop();
            require('swagger-stats').getPromClient().register.clear();
            clearInterval(require('swagger-stats/lib/swsAuth').expireIntervalId);
        });
        const app = new Koa();
        if (service === 'OpenAPI') {
            addSwagger(app, '/open', 'document/open-api.yaml', 'org');
            await checkAccess(t, app, '/open', '/open/swagger-stats');
        } else {
            const stat = new Koa();
            addSwaggerDoc(app, '/v1', 'document/priv-api.yaml');
            addSwaggerDoc(stat, '/stat', 'document/stat-priv-api.yaml');
            initSwaggerStatsOnce([stat, app], {uriPath: '/v1/api-stat'});
            await checkAccess(t, app, '/v1', '/v1/api-stat');
            await checkAccess(t, stat, '/stat', '/v1/api-stat');
        }
    });
}
