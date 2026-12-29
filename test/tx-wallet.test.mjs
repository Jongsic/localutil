import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { startEnv } from './helpers.mjs';

const ACCOUNT = '0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F';
const PK = '46'.repeat(32);
const TO = '0x3535353535353535353535353535353535353535';
const HASH = '0x' + '12'.repeat(32);
const TX = { chainId: 8217, to: TO, value: 5, nonce: 3, gasLimit: 90000, maxFeePerGas: 50000000000, maxPriorityFeePerGas: 1000000000 };

let env, page;
before(async () => {
    env = await startEnv({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = env.page;
    await page.addInitScript(installFakeWallet);
});
after(async () => { await env.close(); });
beforeEach(async () => { await page.goto('about:blank'); });

// A wallet as a page sees it: announced over EIP-6963, next to another one.
function installFakeWallet() {
    const fake = window.fakeWallet = {
        chain: '0x1', accounts: [], calls: [], fail: {}, change: {}, listeners: {}, sent: null, visible: true, allowed: false,
        on(event, fn) { fake.listeners[event] = fn; },
        async request({ method, params }) {
            fake.calls.push(method);
            if (fake.fail[method]) throw Object.assign(new Error('failed: ' + method), { code: fake.fail[method] });
            if (method === 'eth_requestAccounts') { fake.allowed = true; return fake.accounts; }
            if (method === 'eth_accounts') return fake.allowed ? fake.accounts : [];
            if (method === 'wallet_revokePermissions') { fake.allowed = false; fake.listeners.accountsChanged([]); return null; }
            if (method === 'eth_chainId') return fake.chain;
            if (method === 'wallet_switchEthereumChain') { fake.chain = params[0].chainId; return null; }
            if (method === 'eth_sendTransaction') {
                fake.sent = params[0];
                if (fake.hold) await new Promise(done => { fake.release = done; });
                return '0x' + '12'.repeat(32);
            }
            if (method === 'eth_getTransactionByHash') {
                if (!fake.visible) return null;
                const { data, ...rest } = fake.sent;
                return { ...rest, from: rest.from.toLowerCase(), input: data, gasPrice: '0x1', hash: params[0], ...fake.change };
            }
            throw new Error('unexpected ' + method);
        },
    };
    const announce = (rdns, provider) => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { rdns, name: rdns }, provider } }));
    window.addEventListener('eip6963:requestProvider', () => {
        announce('com.other.wallet', { request() { throw new Error('wrong wallet'); } });
        if (!fake.absent) announce(fake.rdns || 'io.metamask', fake);
    });
}

const setup = props => page.evaluate(p => Object.assign(fakeWallet, p), { accounts: [ACCOUNT.toLowerCase()], ...props });
const open = f => env.goto('tx-sign.html#' + new URLSearchParams({ ...TX, ...f }));
const text = sel => page.textContent(sel);
async function connect(kind = 'metamask') {
    await page.click(`[data-kind="${kind}"]`);
    await page.click('#ts-wallet-connect');
    await page.waitForSelector('#ts-signer .tx-kv');
}
const sentRows = () => page.$$eval('.ts-sent .ts-rows .tx-kv', els => Object.fromEntries(els.map(e =>
    [e.querySelector('.tx-kv-key').textContent, e.querySelector('.tx-kv-data').textContent])));

test('MetaMask: warns, switches network, sends the reviewed fields and confirms they match', async () => {
    await open({ data: '0xc01a8c84' });
    await setup({});
    await page.click('[data-kind="metamask"]');
    assert.match(await text('#ts-panel-wallet .warn'), /really sent to the network/);
    await connect();
    assert.equal(await text('#ts-sign'), 'Send with MetaMask');
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-sent .tx-callout.ok');
    assert.deepEqual(await page.evaluate(() => fakeWallet.sent), {
        from: ACCOUNT, to: TO, value: '0x5', data: '0xc01a8c84', chainId: '0x2019', type: '0x2', nonce: '0x3',
        gas: '0x15f90', maxFeePerGas: '0xba43b7400', maxPriorityFeePerGas: '0x3b9aca00',
    });
    assert.ok(await page.evaluate(() => fakeWallet.calls.includes('wallet_switchEthereumChain')));
    assert.deepEqual(await sentRows(), { 'Transaction hash': HASH });
    assert.equal(await page.isVisible('.ts-output'), false);
    assert.ok(await page.isDisabled('#ts-sign'), 'a second click must not send it again');
});

test('MetaMask: lists what the wallet changed', async () => {
    await open({});
    await setup({ change: { gas: '0x186a0', nonce: '0x7' } });
    await connect();
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-sent .tx-callout.warn');
    assert.match(await text('.ts-note'), /changed in the wallet/);
    assert.deepEqual(await sentRows(), { 'Transaction hash': HASH, Nonce: '3 → 7', 'Gas limit': '90000 → 100000' });
});

test('MetaMask: a different recipient is an error, not a fee adjustment', async () => {
    await open({});
    await setup({ change: { to: ACCOUNT } });
    await connect();
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-sent .tx-callout.error');
    assert.equal((await sentRows())['To address'], TO + ' → ' + ACCOUNT);
});

test('MetaMask: refusals send nothing and are explained', async () => {
    await open({});
    await setup({ fail: { wallet_switchEthereumChain: 4902 } });
    await connect();
    const attempt = async () => {
        await page.click('#ts-sign');
        await page.waitForSelector('#ts-sign-error', { state: 'visible' });
        return text('#ts-sign-error');
    };
    assert.match(await attempt(), /does not have this network/);
    await setup({ fail: { eth_sendTransaction: 4001 } });
    assert.match(await attempt(), /Rejected in the wallet/);
    await setup({ fail: {}, accounts: [TO] });
    assert.match(await attempt(), /account in the wallet changed/);
    assert.equal(await page.evaluate(() => fakeWallet.sent), null);
    assert.equal(await page.isVisible('.ts-sent'), false);
});

test('MetaMask: the expected signer still applies, and follows an account switch', async () => {
    await open({ from: TO });
    await setup({});
    await connect();
    await page.click('#ts-sign');
    assert.match(await text('#ts-sign-error'), /not the expected signer/);
    await setup({ accounts: [TO] });
    await page.evaluate(to => fakeWallet.listeners.accountsChanged([to]), TO);
    assert.equal(await text('#ts-signer .tx-kv-data'), TO);
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-sent .tx-callout.ok');
});

test('MetaMask: a send approved after going back to edit is still reported', async () => {
    await open({});
    await setup({ hold: true });
    await connect();
    await page.click('#ts-sign');
    await page.waitForFunction(() => fakeWallet.release);
    await page.click('#ts-edit');
    await page.evaluate(() => fakeWallet.release());
    await page.waitForSelector('.ts-sent .tx-callout.ok');
    assert.ok(await page.isVisible('#ts-form'));
});

test('MetaMask: sends pile up as results, each compared on its own', async () => {
    await open({});
    await setup({ change: { nonce: '0x7' } });
    await connect();
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-badge.warn');
    await page.click('#ts-edit');
    assert.equal(await page.isVisible('.ts-sent'), false);
    assert.ok(await page.isVisible('.ts-entry-tx'));
    await page.fill('#ts-nonce', '8');
    await page.click('#ts-confirm');
    await setup({ change: {} });
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-badge.ok');
    assert.deepEqual(await page.$$eval('.ts-entry', els => els.map(e => [e.open, e.querySelector('.ts-badge').textContent])),
        [[true, 'Matches the review'], [false, 'Differs from the review']]);
});

test('MetaMask: the connection state is explicit, and can be dropped and made again', async () => {
    const state = async () => [await text('#ts-wallet-state'), await page.isVisible('#ts-wallet-connect'),
        await page.isVisible('#ts-wallet-disconnect'), await page.isEnabled('#ts-sign'), await page.$('#ts-signer .tx-kv') !== null];
    const off = ['Not connected', true, false, false, false];
    const on = ['Connected', false, true, true, true];
    await open({});
    await setup({});
    await page.click('[data-kind="metamask"]');
    assert.deepEqual(await state(), off);
    await page.click('#ts-wallet-connect');
    await page.waitForSelector('#ts-signer .tx-kv');
    assert.deepEqual(await state(), on);

    // Disconnect gives the permission back, so MetaMask asks for an account again.
    await page.click('#ts-wallet-disconnect');
    await page.waitForFunction(() => !fakeWallet.allowed);
    assert.deepEqual(await state(), off);
    await setup({ accounts: [TO] });
    await page.click('#ts-wallet-connect');
    await page.waitForSelector('#ts-signer .tx-kv');
    assert.equal(await text('#ts-signer .tx-kv-data'), TO);

    // Access removed inside MetaMask
    await page.evaluate(() => fakeWallet.listeners.accountsChanged([]));
    assert.deepEqual(await state(), off);
});

test('MetaMask: access granted earlier shows as connected without a prompt', async () => {
    await open({});
    await setup({ allowed: true });
    await page.click('[data-kind="metamask"]');
    await page.waitForSelector('#ts-signer .tx-kv');
    assert.equal(await text('#ts-wallet-state'), 'Connected');
    assert.equal(await page.evaluate(() => fakeWallet.calls.includes('eth_requestAccounts')), false);

    // Without support for giving access back, the page still lets go of it.
    await setup({ fail: { wallet_revokePermissions: -32601 } });
    await page.click('#ts-wallet-disconnect');
    await page.click('[data-kind="pk"]');
    await page.click('[data-kind="metamask"]');
    await page.waitForTimeout(100);
    assert.equal(await text('#ts-wallet-state'), 'Not connected');
});

test('MetaMask: missing wallet', async () => {
    await page.addInitScript(() => { window.fakeWallet.absent = true; });
    await open({});
    await page.click('[data-kind="metamask"]');
    await page.click('#ts-wallet-connect');
    assert.match(await text('#ts-wallet-error'), /not found/);
});

// What Kaia Wallet 3.5.2 does: it keeps the gas price only, and refuses without an error code.
const KAIA = 'io.kaia.wallet';

test('Kaia Wallet: a legacy transaction is sent as reviewed', async () => {
    await page.addInitScript(rdns => Object.assign(window.fakeWallet, { rdns, absent: false }), KAIA);
    const { maxFeePerGas, maxPriorityFeePerGas, ...rest } = TX;
    await env.goto('tx-sign.html#' + new URLSearchParams({ ...rest, type: 0, gasPrice: 50000000000 }));
    await setup({ change: { gasPrice: '0xba43b7400' } });
    await connect('kaia');
    assert.equal(await text('#ts-sign'), 'Send with Kaia Wallet');
    assert.equal(await page.isVisible('#ts-wallet-fees'), false);
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-sent .tx-callout.ok');
    assert.equal(await text('.ts-entry-title'), 'Sent with Kaia Wallet');
    assert.deepEqual(await page.evaluate(() => fakeWallet.sent), {
        from: ACCOUNT, to: TO, value: '0x5', data: '0x', chainId: '0x2019', nonce: '0x3', gas: '0x15f90', gasPrice: '0xba43b7400',
    });
});

test('Kaia Wallet: says beforehand that EIP-1559 fees are not kept, and lists it afterwards', async () => {
    await page.addInitScript(rdns => Object.assign(window.fakeWallet, { rdns, absent: false }), KAIA);
    await open({});
    await setup({ change: { type: '0x0', gasPrice: '0x5d21dba00' } });
    await connect('kaia');
    assert.ok(await page.isVisible('#ts-wallet-fees'));
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-sent .tx-callout.warn');
    const rows = await sentRows();
    assert.equal(rows['Transaction type'], '2 → 0');
    assert.equal(rows['Gas price'], '— → 25 gwei');
});

test('Kaia Wallet: found without an announcement, apart from MetaMask, and refusals are recognised', async () => {
    await page.addInitScript(() => { window.fakeWallet.absent = true; window.klaytn = Object.assign(window.fakeWallet, { isKaikas: true }); });
    await open({});
    await setup({});
    await connect('kaia');
    await page.click('[data-kind="metamask"]');
    assert.equal(await text('#ts-wallet-state'), 'Not connected');
    assert.ok(await page.isDisabled('#ts-sign'));
    assert.equal(await page.isVisible('#ts-wallet-fees'), false);
    await page.click('#ts-wallet-connect');
    assert.match(await text('#ts-wallet-error'), /not found/);
    await page.click('[data-kind="kaia"]');
    assert.equal(await text('#ts-wallet-state'), 'Connected');
    assert.equal(await text('#ts-wallet-error'), '');
    await page.evaluate(() => {
        const { request } = fakeWallet;
        fakeWallet.request = r => r.method === 'eth_sendTransaction'
            ? Promise.reject(new Error('Kaikas Tx Signature: User denied transaction signature.')) : request(r);
    });
    await page.click('#ts-sign');
    await page.waitForSelector('#ts-sign-error', { state: 'visible' });
    assert.equal(await text('#ts-sign-error'), 'Rejected in the wallet.');
});

test('curl: the copied command delivers the raw transaction through a real shell', async () => {
    const bodies = [];
    const rpc = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => { bodies.push([req.method, req.url, req.headers['content-type'], body]); res.end('{}'); });
    });
    await new Promise(done => rpc.listen(0, '127.0.0.1', done));
    try {
        await open({});
        await page.fill('#ts-pk', PK);
        await page.click('#ts-sign');
        await page.waitForSelector('.ts-output', { state: 'visible' });
        const raw = await page.inputValue('.ts-raw');
        assert.ok(await page.isDisabled('.ts-curl-copy'));
        assert.ok((await page.inputValue('.ts-curl')).includes(raw));
        await page.fill('.ts-rpc', 'ftp://x');
        assert.match(await text('.ts-rpc-error'), /http/);

        // A quote in the URL must not end the shell string.
        await page.fill('.ts-rpc', `http://127.0.0.1:${rpc.address().port}/key?a=';echo$IFS'pwned&b=1`);
        await page.click('.ts-curl-copy');
        await page.waitForSelector('#toast.show');
        const command = await page.evaluate(() => navigator.clipboard.readText());
        const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command]);
        assert.equal(stdout, '{}');
        const [[method, url, type, body]] = bodies;
        assert.deepEqual([method, type], ['POST', 'application/json']);
        assert.equal(url, '/key?a=%27;echo$IFS%27pwned&b=1');
        assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] });
    } finally { rpc.close(); }
});

test('no page errors', () => assert.deepEqual(env.errors, []));
