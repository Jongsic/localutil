import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEnv } from './helpers.mjs';

const MNEMONIC = 'test test test test test test test test test test test junk';
const TO = '0x3535353535353535353535353535353535353535';

// Exchanges recorded from a real device, from LedgerJS's own hw-app-eth tests
// (path 44'/60'/0'/0/0): a plain transfer, and an ERC-1155 call in two blocks.
const RECORDED = [
    {
        apdus: ['e00400003f058000002c8000003c80000000000000000000000002e801808417d78400850c529dc58c82520894b0b5b0106d69fe64545a60a68c014f7570d3f8610180c0'],
        reply: '00339a8118c0329e403415129205d1d019e5fc5c95bc746b7e9e6efde3ddebfc1107c0393a6bba61a6f3eabc9a1d8298820fd0316436b49b0bc4082bfab81531e39000',
        link: { chainId: 1, to: '0xB0b5B0106D69fE64545A60A68C014f7570D3F861', value: 1, nonce: 0, gasLimit: 21000, maxFeePerGas: 52925678988, maxPriorityFeePerGas: 400000000 },
    },
    {
        apdus: [
            'e0040000ff058000002c8000003c80000000000000000000000002f8ee01808414dc9380850d54eb0ea883010ab494d07dc4262bcdbf85190c01c996b4c06a461d243080b8c4f242432a0000000000000000000000006cbcd73cd8e8a42844662f0a0e76d7f79afd933d000000000000000000000000b0b5b0106d69fe64545a60a68c014f7570d3f861000000000000000000000000000000000000000000000000000000000004041c000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000',
            'e004800007000000000000c0',
        ],
        reply: '016467047c39c2c3db9dbe8aa03802c80830beb659f0eed7470735098f2c44cfae7b2aa36e2f31c6e0d37a00b93789ef4eef4fd016dd3b92fa893e7e741a152be99000',
        link: {
            chainId: 1, to: '0xd07dc4262bcdbf85190c01c996b4c06a461d2430', value: 0, nonce: 0, gasLimit: 68276,
            maxFeePerGas: 57259265704, maxPriorityFeePerGas: 350000000,
            data: '0xf242432a0000000000000000000000006cbcd73cd8e8a42844662f0a0e76d7f79afd933d000000000000000000000000b0b5b0106d69fe64545a60a68c014f7570d3f861000000000000000000000000000000000000000000000000000000000004041c000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000000',
        },
    },
];

let env, page;
before(async () => { env = await startEnv(); page = env.page; await page.addInitScript(installFakeLedger); });
after(async () => { await env.close(); });
beforeEach(async () => { await page.goto('about:blank'); });

// A Ledger with the Ethereum app open, behind navigator.hid. It speaks the
// 64-byte packet protocol and parses what it is sent the way the app does.
function installFakeLedger() {
    const fake = window.fakeLedger = {
        mnemonic: '', version: [1, 24, 0], flags: 1, status: null, replay: null, hold: false,
        log: [], received: null, rx: null, tx: null,
        handle(apdu) {
            const hex = ethers.hexlify(apdu).slice(2);
            fake.log.push(hex);
            const done = (body = '') => ethers.getBytes('0x' + body + '9000');
            if (fake.status && apdu[1] !== 0x06 && apdu[1] !== 0x02) return ethers.getBytes(fake.status);
            if (fake.appClosed) return ethers.getBytes('0x6e01');
            if (apdu[1] === 0x06) return done(ethers.hexlify(new Uint8Array([fake.flags, ...fake.version])).slice(2));
            const data = apdu.slice(5);
            if (data.length !== apdu[4]) throw new Error('bad Lc');
            const readPath = () => 'm/' + Array.from({ length: data[0] }, (_, i) => {
                const n = new DataView(data.buffer, data.byteOffset).getUint32(1 + i * 4);
                return n >= 0x80000000 ? (n - 0x80000000) + "'" : String(n);
            }).join('/');
            const seed = () => ethers.HDNodeWallet.fromPhrase(fake.mnemonic, '', 'm');
            if (apdu[1] === 0x02) {
                const pub = fake.publicKey || seed().derivePath(readPath()).signingKey.publicKey;
                const ascii = ethers.hexlify(ethers.toUtf8Bytes(ethers.computeAddress(pub).slice(2))).slice(2);
                return done('41' + pub.slice(2) + '28' + ascii);
            }
            if (apdu[2] === 0x00) {
                fake.tx = { path: readPath(), bytes: [...data.slice(1 + data[0] * 4)] };
            } else fake.tx.bytes.push(...data);
            if (fake.replay) return ethers.getBytes('0x' + (fake.replay[hex] || '6f00'));
            const raw = ethers.hexlify(new Uint8Array(fake.tx.bytes));
            // Like the app, finish as soon as the bytes form a whole transaction —
            // for a legacy one, also when only the six base fields have arrived.
            if (fake.tx.bytes[0] >= 0xc0) {
                const head = fake.tx.bytes[0] - 0xf7;
                const declared = head > 0 ? 1 + head + Number(BigInt('0x' + raw.slice(4, 4 + head * 2))) : 1 + fake.tx.bytes[0] - 0xc0;
                const missing = declared - fake.tx.bytes.length;
                // 5 bytes: chain ID 8217 and the two empty fields after it
                if (missing > 0 && missing <= 5) throw new Error('block ended before the chain ID');
                if (missing > 0) return done();
            } else {
                try { ethers.decodeRlp('0x' + raw.slice(4)); } catch (e) { return done(); }
            }
            fake.received = raw;
            const sig = seed().derivePath(fake.tx.path).signingKey.sign(ethers.keccak256(raw));
            return done('1b' + sig.r.slice(2) + sig.s.slice(2)); // v is deliberately not dependable
        },
    };
    const hid = new EventTarget();
    const device = Object.assign(new EventTarget(), {
        vendorId: 0x2c97, opened: false, collections: [{ usagePage: 0xffa0 }],
        async open() { this.opened = true; },
        async close() { this.opened = false; },
        async sendReport(id, packet) {
            if (id !== 0 || packet.length !== 64 || packet[2] !== 5) throw new Error('bad packet');
            const seq = packet[3] << 8 | packet[4];
            if (seq === 0) fake.rx = { length: packet[5] << 8 | packet[6], bytes: [] };
            fake.rx.bytes.push(...packet.slice(seq === 0 ? 7 : 5));
            if (fake.rx.bytes.length < fake.rx.length) return;
            const reply = fake.handle(new Uint8Array(fake.rx.bytes.slice(0, fake.rx.length)));
            if (fake.hold && fake.log.at(-1).startsWith('e004')) return;
            const payload = [reply.length >> 8, reply.length & 255, ...reply];
            const emit = (channel, n, body) => {
                const out = new Uint8Array(64);
                out.set([...channel, 5, n >> 8, n & 255, ...body]);
                device.dispatchEvent(Object.assign(new Event('inputreport'), { data: new DataView(out.buffer) }));
            };
            setTimeout(() => {
                emit([packet[0] ^ 1, packet[1]], 0, [0, 2, 0x69, 0x85]); // someone else's reply
                for (let i = 0; i * 59 < payload.length; i++) emit(packet.slice(0, 2), i, payload.slice(i * 59, (i + 1) * 59));
            });
        },
    });
    hid.getDevices = async () => [];
    hid.requestDevice = async () => fake.noDevice ? [] : [device];
    fake.unplug = () => hid.dispatchEvent(Object.assign(new Event('disconnect'), { device }));
    Object.defineProperty(navigator, 'hid', { value: hid, configurable: true });
}

const setup = props => page.evaluate(p => Object.assign(window.fakeLedger, p), { mnemonic: MNEMONIC, ...props });
const address = path => page.evaluate(([m, p]) => ethers.HDNodeWallet.fromPhrase(m, '', p).address, [MNEMONIC, path]);
const link = f => 'tx-sign.html#' + new URLSearchParams(f);
const BASE = { chainId: 8217, to: TO, value: 5, nonce: 1, gasLimit: 90000, maxFeePerGas: 50000000000, maxPriorityFeePerGas: 1000000000 };

async function connect() {
    await page.click('[data-kind="ledger"]');
    await page.click('#ts-ledger-connect');
    await page.waitForFunction(() => !document.querySelector('#ts-ledger-connect').disabled);
}
const sign = async () => {
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-output', { state: 'visible' });
    return page.inputValue('.ts-raw');
};
const signerRow = () => page.$eval('#ts-signer .tx-kv-data', e => e.textContent);

for (const [i, rec] of RECORDED.entries()) {
    test('recorded device exchange ' + (i + 1) + ' is reproduced byte for byte', async () => {
        await env.goto(link(rec.link));
        const replay = Object.fromEntries(rec.apdus.map((a, n) => [a, n === rec.apdus.length - 1 ? rec.reply : '9000']));
        await page.evaluate(([replay, rec]) => {
            // The recordings hold no address, so take the key from the first signature.
            const tx = '0x' + rec.apdus.map((a, n) => a.slice(n ? 10 : 52)).join('');
            const sig = { r: '0x' + rec.reply.slice(2, 66), s: '0x' + rec.reply.slice(66, 130), yParity: Number(rec.reply.slice(0, 2)) };
            Object.assign(fakeLedger, { replay, publicKey: ethers.SigningKey.recoverPublicKey(ethers.keccak256(tx), sig) });
        }, [replay, rec]);
        await connect();
        await page.selectOption('#ts-scheme', 'bip44');
        await page.waitForFunction(() => document.querySelector('#ts-account').options.length === 10 && !document.querySelector('#ts-account').disabled);
        const raw = await sign();
        assert.deepEqual(await page.evaluate(() => fakeLedger.log.filter(a => a.startsWith('e004'))), rec.apdus);
        assert.ok(raw.includes(rec.reply.slice(2, 66)));
        // The device's own account: the ERC-1155 call moves a token out of it.
        assert.equal(await signerRow(), '0x6cBCD73CD8e8a42844662f0A0e76D7F79Afd933d');
    });
}

test('signs EIP-1559 and legacy transactions of every awkward length', async () => {
    await env.goto(link(BASE));
    await setup({});
    const bad = await page.evaluate(async () => {
        const link = await LedgerEth.connect();
        const path = "m/44'/60'/0'/0/0";
        const from = await link.getAddress(path);
        const out = [];
        for (const type of [0, 2]) {
            // Lengths around the first and second 255-byte block boundary
            for (const len of [0, 1, 60, ...Array.from({ length: 60 }, (_, i) => 150 + i), ...Array.from({ length: 60 }, (_, i) => 405 + i)]) {
                const tx = ethers.Transaction.from({
                    type, chainId: 8217, nonce: 3, to: '0x' + '35'.repeat(20), value: 7n, gasLimit: 90000, data: '0x' + 'ab'.repeat(len),
                    ...(type ? { maxFeePerGas: 9n, maxPriorityFeePerGas: 1n } : { gasPrice: 9n }),
                });
                try {
                    fakeLedger.received = null;
                    const { r, s } = await link.signTransaction(path, tx.unsignedSerialized);
                    const ok = fakeLedger.received === tx.unsignedSerialized
                        && [0, 1].some(yParity => ethers.recoverAddress(tx.unsignedHash, { r, s, yParity }) === from);
                    if (!ok) out.push([type, len]);
                } catch (e) { out.push([type, len, e.message]); }
            }
        }
        link.close();
        return out;
    });
    assert.deepEqual(bad, []);
});

test('a legacy transaction from the page is signed and checked', async () => {
    const { maxFeePerGas, maxPriorityFeePerGas, ...rest } = BASE;
    await env.goto(link({ ...rest, type: 0, gasPrice: 25000000000 }));
    await setup({});
    await connect();
    const raw = await sign();
    const d = await page.evaluate(r => { const t = TxCore.decode(r); return [t.from, String(t.chainId), t.type]; }, raw);
    assert.deepEqual(d, [await address("m/44'/60'/0'/0/0"), '8217', 0]);
});

test('the expected signer is found on whichever path it uses', async () => {
    await env.goto('tx-sign.html');
    const from = await address("m/44'/60'/0'/7");
    await page.goto('about:blank');
    await env.goto(link({ ...BASE, from }));
    await setup({});
    await connect();
    assert.equal(await page.inputValue('#ts-scheme'), 'legacy');
    assert.equal(await page.inputValue('#ts-account'), "m/44'/60'/0'/7");
    assert.equal(await signerRow(), from);
    await sign();
});

test('a custom path reads its own address, and an unknown expected signer is reported', async () => {
    await env.goto(link({ ...BASE, from: TO }));
    await setup({});
    await connect();
    assert.match(await page.textContent('#ts-ledger-error'), /not among the first accounts/);
    await page.selectOption('#ts-scheme', 'custom');
    await page.waitForSelector('#ts-path', { state: 'visible' });
    await page.fill('#ts-path', "m/44'/60'/3'/0/4");
    await page.click('#ts-path-read');
    await page.waitForSelector('#ts-signer .tx-kv');
    assert.equal(await signerRow(), await address("m/44'/60'/3'/0/4"));
    await page.click('#ts-sign');
    assert.match(await page.textContent('#ts-sign-error'), /not the expected signer/);
    assert.equal(await page.evaluate(() => fakeLedger.log.some(a => a.startsWith('e004'))), false);

    await page.fill('#ts-path', 'm/44/x');
    await page.click('#ts-path-read');
    await page.waitForFunction(() => /derivation path/.test(document.querySelector('#ts-ledger-error').textContent));
});

test('device refusals are explained and leave no output', async () => {
    await env.goto(link({ ...BASE, data: '0xc01a8c84' + '00'.repeat(32) }));
    await setup({ flags: 0, version: [1, 22, 2] });
    await connect();
    assert.ok(await page.isVisible('#ts-ledger-old'));
    assert.match(await page.textContent('#ts-ledger-blind'), /Blind signing is off/);
    for (const [status, message] of [['0x6985', /Rejected/], ['0x6a80', /turn on Blind signing/], ['0x6f42', /0x6f42/]]) {
        await setup({ status });
        await page.click('#ts-sign');
        await page.waitForSelector('#ts-sign-error', { state: 'visible' });
        assert.match(await page.textContent('#ts-sign-error'), message);
        assert.equal(await page.isVisible('.ts-output'), false);
    }
});

test('unplugging while the device waits ends the request', async () => {
    await env.goto(link(BASE));
    await setup({ hold: true });
    await connect();
    await page.click('#ts-sign');
    await page.waitForFunction(() => fakeLedger.log.some(a => a.startsWith('e004')));
    assert.match(await page.textContent('#ts-ledger-status'), /approve on the Ledger/);
    await page.evaluate(() => fakeLedger.unplug());
    await page.waitForSelector('#ts-ledger-pick', { state: 'hidden' });
    assert.equal(await page.$('#ts-signer .tx-kv'), null);
    assert.equal(await page.textContent('#ts-ledger-state'), 'Not connected');
    assert.ok(await page.isDisabled('#ts-sign'));

    // Plugged in again, it connects afresh; Disconnect lets it go.
    await setup({ hold: false });
    await page.click('#ts-ledger-connect');
    await page.waitForSelector('#ts-signer .tx-kv');
    assert.equal(await page.textContent('#ts-ledger-state'), 'Connected');
    assert.equal(await page.isVisible('#ts-ledger-connect'), false);
    await page.waitForFunction(() => !document.querySelector('#ts-ledger-disconnect').disabled);
    await page.click('#ts-ledger-disconnect');
    assert.equal(await page.textContent('#ts-ledger-state'), 'Not connected');
    assert.equal(await page.$('#ts-signer .tx-kv'), null);
});

test('a closed app, no device and an unsupported browser each say what to do', async () => {
    await env.goto(link(BASE));
    await setup({ appClosed: true });
    await connect();
    assert.match(await page.textContent('#ts-ledger-error'), /Open the Ethereum app/);
    await setup({ appClosed: false, noDevice: true });
    await page.click('#ts-ledger-connect');
    await page.waitForFunction(() => /No Ledger was selected/.test(document.querySelector('#ts-ledger-error').textContent));
    await page.evaluate(() => Object.defineProperty(navigator, 'hid', { value: undefined }));
    await page.click('#ts-ledger-connect');
    await page.waitForFunction(() => /Chromium/.test(document.querySelector('#ts-ledger-error').textContent));
});

test('no page errors', () => assert.deepEqual(env.errors, []));
