import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEnv } from './helpers.mjs';

// EIP-155's own worked example: key 0x46…46, chain 1, nonce 9.
const EIP155_PK = '46'.repeat(32);
const EIP155_ADDR = '0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F';
const EIP155_RAW = '0xf86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a76400008025a028ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276a067cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83';
const TO = '0x3535353535353535353535353535353535353535';
// Coinbase transaction of the Bitcoin genesis block
const GENESIS = '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000';

let env, page;
before(async () => {
    env = await startEnv({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = env.page;
});
after(async () => { await env.close(); });
beforeEach(async () => { await page.goto('about:blank'); });

const LEGACY_LINK = new URLSearchParams({
    chainId: '1', type: '0', to: TO, value: '1000000000000000000', nonce: '9', gasLimit: '21000', gasPrice: '20000000000',
});
const rows = (scope) => page.$$eval(`${scope} .tx-kv`, els => Object.fromEntries(els.map(e =>
    [e.querySelector('.tx-kv-key').textContent, e.querySelector('.tx-kv-val').innerText.trim()])));
const visible = sel => page.isVisible(sel);
const raw = () => page.inputValue('.ts-raw');

async function confirm() {
    await page.click('#ts-confirm');
    await page.waitForSelector('#ts-check', { state: 'visible' });
}
async function fill(values) {
    for (const [id, v] of Object.entries(values)) await page.fill('#ts-' + id, v);
}

test('sign: reproduces the EIP-155 example byte for byte', async () => {
    await env.goto('tx-sign.html#' + LEGACY_LINK);
    await page.fill('#ts-pk', EIP155_PK);
    assert.equal((await rows('#ts-signer')).Address, EIP155_ADDR);
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-output', { state: 'visible' });
    assert.equal(await raw(), EIP155_RAW);
});

test('sign: EIP-1559 on another chain matches ethers, with units and calldata', async () => {
    await env.goto('tx-sign.html');
    const data = await page.evaluate(to => new ethers.Interface(['function transfer(address,uint256)'])
        .encodeFunctionData('transfer', [to, 5n]), TO);
    await fill({
        chainId: '8217', to: TO, value: '0.5', data, nonce: '3', gasLimit: '60000',
        maxFeePerGas: '27.5', maxPriorityFeePerGas: '1',
    });
    await confirm();
    await page.fill('#ts-pk', '0x' + EIP155_PK);
    const review = await rows('#ts-review');
    assert.equal(review.Network, 'Kaia (8217)');
    assert.equal(review.Value, '0.5 KAIA');
    assert.equal(review.Function, 'transfer(address,uint256)');
    assert.equal(review['Highest possible fee'], '0.00165 KAIA');
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-output', { state: 'visible' });
    const expected = await page.evaluate(([pk, to, data]) => new ethers.Wallet(pk).signTransaction({
        type: 2, chainId: 8217, to, value: 5n * 10n ** 17n, data, nonce: 3, gasLimit: 60000,
        maxFeePerGas: 27500000000n, maxPriorityFeePerGas: 1000000000n,
    }), ['0x' + EIP155_PK, TO, data]);
    assert.equal(await raw(), expected);

    // Going back to edit folds the signed result; it is no longer the current one.
    await page.click('#ts-edit');
    await page.fill('#ts-nonce', '4');
    await confirm();
    assert.equal(await visible('.ts-output'), false);

    // The next one joins it on top, and both keep what they were made from.
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-output', { state: 'visible' });
    assert.notEqual(await raw(), expected);
    const entries = await page.$$eval('.ts-entry', els => els.map(e => [e.open, e.querySelector('.ts-entry-no').textContent,
        e.querySelector('.ts-entry-title').textContent, e.querySelector('.ts-entry-tx').textContent]));
    assert.deepEqual(entries, ['4', '3'].map((nonce, i) =>
        [i === 0, '#' + (2 - i), 'Signed with a private key', `Kaia (8217) · nonce ${nonce} · 0.5 KAIA → ${TO}`]));
    await page.click('.ts-entry:last-child > summary');
    assert.equal(await page.inputValue('.ts-entry:last-child .ts-raw'), expected);
    await page.click('.ts-entry:last-child .ts-entry-details > summary');
    const kept = await rows('.ts-entry:last-child .ts-entry-fields');
    assert.equal(kept.Nonce, '3');
    assert.ok(kept.From.startsWith(EIP155_ADDR));
});

test('sign: the form and the review are never shown together', async () => {
    const steps = async () => [await visible('#ts-form'), await visible('#ts-check')];
    await env.goto('tx-sign.html');
    assert.deepEqual(await steps(), [true, false]);

    // Confirm opens up once the transaction is complete.
    assert.ok(await page.isDisabled('#ts-confirm'));
    await fill({ chainId: '1', to: TO, nonce: '0', gasLimit: '21000', maxFeePerGas: '2' });
    assert.equal((await page.textContent('#ts-left-names')).trim(), 'Max priority fee per gas');
    const marked = () => page.$$eval('.ts-missing', els => els.map(e => e.dataset.field));
    assert.deepEqual(await marked(), ['ts-maxPriorityFeePerGas']);
    await fill({ maxPriorityFeePerGas: '1' });
    assert.deepEqual(await marked(), []);
    assert.ok(await page.isEnabled('#ts-confirm'));
    assert.equal(await visible('#ts-left'), false);
    assert.equal(new URL(page.url()).hash, '');
    await confirm();
    assert.deepEqual(await steps(), [false, true]);
    const first = page.url();
    assert.match(new URL(first).hash, /^#z=[A-Za-z0-9_-]+$/);

    // Editing and confirming again gives the new transaction its own address.
    await page.click('#ts-edit');
    assert.deepEqual(await steps(), [true, false]);
    assert.equal(await page.inputValue('#ts-to'), TO);
    await page.fill('#ts-nonce', '5');
    await confirm();
    assert.notEqual(page.url(), first);
    assert.equal((await rows('#ts-review')).Nonce, '5');

    // Back walks through the same steps.
    await page.goBack();
    await page.waitForSelector('#ts-form', { state: 'visible' });
    assert.equal(await page.inputValue('#ts-nonce'), '5');
    await page.goBack();
    await page.waitForSelector('#ts-review .tx-kv');
    assert.deepEqual(await steps(), [false, true]);
    assert.equal((await rows('#ts-review')).Nonce, '0');
});

test('sign: a link opens on the review, and Back returns to it after Edit', async () => {
    await env.goto('tx-sign.html#' + LEGACY_LINK + '&from=' + EIP155_ADDR);
    const review = await rows('#ts-review');
    assert.equal(review.Value, '1 ETH');
    assert.equal(review['Gas price'], '20 gwei');
    assert.match(review['Expected signer'], new RegExp(EIP155_ADDR));
    assert.equal(await visible('#ts-form'), false);

    await page.click('#ts-edit');
    assert.equal(await page.inputValue('#ts-from'), EIP155_ADDR);
    await page.goBack();
    await page.waitForSelector('#ts-review .tx-kv');
    assert.deepEqual(await rows('#ts-review'), review);
});

test('sign: the confirmed address restores every field and leaves the key out', async () => {
    await env.goto('tx-sign.html#' + LEGACY_LINK + '&from=' + EIP155_ADDR);
    const review = await rows('#ts-review');
    await page.fill('#ts-pk', EIP155_PK);
    await page.click('#ts-edit');
    await confirm();
    await page.click('#ts-share');
    await page.waitForSelector('#toast.show');
    const link = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(link, page.url());

    const payload = await page.evaluate(async z => {
        const bytes = Uint8Array.from(atob(z.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
        return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
    }, new URL(link).hash.slice(3));
    assert.ok(!payload.includes(EIP155_PK));
    const p = new URLSearchParams(payload);
    for (const [k, v] of LEGACY_LINK) assert.equal(p.get(k), v, k);
    assert.equal(p.get('from'), EIP155_ADDR);

    await page.goto('about:blank');
    await page.goto(link, { waitUntil: 'networkidle' });
    assert.deepEqual(await rows('#ts-review'), review);

    // A truncated link says so and leaves nothing to sign.
    await page.goto('about:blank');
    await page.goto(link.slice(0, -30), { waitUntil: 'networkidle' });
    assert.ok(await visible('#ts-link-warn'));
    assert.match(await page.textContent('#ts-link-warn'), /could not be read/);
    assert.equal(await visible('#ts-check'), false);
});

test('sign: refuses bad fields, an unexpected signer and a mistyped address', async () => {
    await env.goto('tx-sign.html');
    await fill({
        chainId: '1', to: EIP155_ADDR.replace('9d8A', '9d8a'), nonce: '0', gasLimit: '21000',
        maxFeePerGas: '1', maxPriorityFeePerGas: '2',
    });
    await page.press('#ts-maxPriorityFeePerGas', 'Tab');
    assert.match(await page.textContent('#ts-to-error'), /checksum/);
    assert.match(await page.textContent('#ts-maxPriorityFeePerGas-error'), /cannot be higher/);
    assert.ok(await page.isDisabled('#ts-confirm'));

    await fill({ to: TO, maxPriorityFeePerGas: '1', from: TO });
    await confirm();
    await page.fill('#ts-pk', EIP155_PK);
    await page.click('#ts-sign');
    assert.match(await page.textContent('#ts-sign-error'), /not the expected signer/);
    assert.equal(await page.$('.ts-entry'), null);
});

test('sign: a link with contradicting or malformed parameters is flagged', async () => {
    await env.goto('tx-sign.html#chainId=1&to=' + TO + '&value=1.5&gasPrice=1&nonce=0&gasLimit=21000');
    assert.ok(await visible('#ts-link-warn'));
    assert.equal(await page.inputValue('#ts-value'), '1.5');
    assert.notEqual(await page.textContent('#ts-value-error'), '');
    // The form is hidden, so the review names the field to fix.
    assert.deepEqual(Object.keys(await rows('#ts-review')), ['Value', 'Max fee per gas', 'Max priority fee per gas']);
});

test('sign: a function signature names the call, travels in the link, and is checked', async () => {
    const encode = (sig, args) => page.evaluate(([s, a]) => new ethers.Interface(['function ' + s]).encodeFunctionData(s.split('(')[0], a), [sig, args]);
    await env.goto('tx-sign.html');
    const data = await encode('settle(uint256,address)', ['42', TO]);
    await fill({ chainId: '1', to: TO, data, nonce: '0', gasLimit: '90000', maxFeePerGas: '2', maxPriorityFeePerGas: '1' });
    const error = async sig => {
        await page.fill('#ts-sig', sig);
        await page.press('#ts-sig', 'Tab');
        return page.textContent('#ts-sig-error');
    };
    // Another function: the typed data is not a call of it, so its arguments start empty.
    assert.equal(await error('settle(uint256 id, uint256 to)'), '');
    assert.deepEqual(await page.$$eval('#ts-args input', els => els.map(e => e.value)), ['', '']);
    assert.ok(await page.isDisabled('#ts-confirm'));
    assert.match(await page.textContent('#ts-left-names'), /Arguments/);
    assert.match(await error('settle(('), /Enter a function signature/);
    // The right one takes its arguments from the data typed before.
    assert.equal(await error('function settle(uint id, address) external returns (bool);'), '');
    assert.deepEqual(await page.$$eval('#ts-args input', els => els.map(e => e.value)), ['42', TO]);
    assert.equal(await page.inputValue('#ts-data'), data);

    await confirm();
    let review = await rows('#ts-review');
    assert.equal(review.Function, 'settle(uint256,address)');
    assert.equal(review['id (uint256)'], '42');
    assert.equal(review['1 (address)'], TO, 'an unnamed argument falls back to its position');

    const link = page.url();
    await page.goto('about:blank');
    await page.goto(link, { waitUntil: 'networkidle' });
    assert.deepEqual(await rows('#ts-review'), review);

    // Signing is unaffected by it.
    await page.fill('#ts-pk', EIP155_PK);
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-output', { state: 'visible' });
    const signed = await raw();

    // In a link, a signature that does not fit simply goes unused.
    const base = { chainId: 1, to: TO, value: 0, data, nonce: 0, gasLimit: 90000, maxFeePerGas: 2e9, maxPriorityFeePerGas: 1e9 };
    for (const sig of ['harmless(uint256 id,address to)', 'settle((']) {
        await page.goto('about:blank');
        await env.goto('tx-sign.html#' + new URLSearchParams({ ...base, sig }));
        review = await rows('#ts-review');
        assert.match(review.Function, new RegExp('^' + data.slice(0, 10)));
        assert.equal(review['id (uint256)'], undefined);
        assert.equal(await visible('#ts-link-warn'), false);
    }
    await page.fill('#ts-pk', EIP155_PK);
    await page.click('#ts-sign');
    await page.waitForSelector('.ts-output', { state: 'visible' });
    assert.equal(await raw(), signed);

    // Bytes the arguments do not account for make it unusable, too.
    await page.goto('about:blank');
    await env.goto('tx-sign.html#' + new URLSearchParams({ ...base, data: data + '00', sig: 'settle(uint256 id,address to)' }));
    assert.match((await rows('#ts-review')).Function, new RegExp('^' + data.slice(0, 10)));
});

test('sign: the data is custom by default, and a known function is found by typing', async () => {
    await env.goto('tx-sign.html');
    assert.match(await page.getAttribute('#ts-sig', 'placeholder'), /^Custom/);
    assert.equal(await page.isEditable('#ts-data'), true);
    assert.equal(await visible('[data-field="ts-args"]'), false);
    const options = () => page.$$eval('#ts-sig-list .ts-option-sig', els => els.map(e => e.textContent));

    await page.focus('#ts-sig');
    assert.match(await page.textContent('#ts-sig-list .ts-option'), /^Custom/);
    assert.ok((await options()).length > 20, 'every bundled function is listed while nothing is typed');

    await page.keyboard.type('transfer(');
    const found = await options();
    assert.ok(found.includes('transfer(address to, uint256 value)'));
    const starting = found.filter(o => o.startsWith('transfer('));
    assert.deepEqual(found.slice(0, starting.length), starting, 'functions starting with the typed text come first');
    assert.ok(found.every(o => /transfer\(/i.test(o)));
    await page.click('#ts-sig-list .ts-option:has-text("transfer(address to, uint256 value)")');
    assert.equal(await page.inputValue('#ts-sig'), 'transfer(address to, uint256 value)');
    assert.equal(await visible('#ts-sig-list'), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ts-arg-0', 'the first argument is ready to type');
    assert.deepEqual(await page.$$eval('#ts-args label', els => els.map(e => e.textContent)), ['to (address)', 'value (uint256)']);

    // No data until every argument is in, then the encoded call.
    assert.equal(await page.isEditable('#ts-data'), false);
    await page.fill('#ts-arg-0', TO);
    assert.equal(await page.inputValue('#ts-data'), '');
    await page.fill('#ts-arg-1', '5');
    const data = await page.evaluate(to => new ethers.Interface(['function transfer(address,uint256)'])
        .encodeFunctionData('transfer', [to, 5n]), TO);
    assert.equal(await page.inputValue('#ts-data'), data);

    await fill({ chainId: '1', to: TO, nonce: '0', gasLimit: '60000', maxFeePerGas: '2', maxPriorityFeePerGas: '1' });
    await confirm();
    const review = await rows('#ts-review');
    assert.equal(review.Function, 'transfer(address,uint256)');
    assert.equal(review['to (address)'], TO);
    assert.equal(review['value (uint256)'], '5');
    assert.equal(review.Data, data);

    // The link brings the function and its arguments back.
    const link = page.url();
    await page.goto('about:blank');
    await page.goto(link, { waitUntil: 'networkidle' });
    assert.deepEqual(await rows('#ts-review'), review);
    await page.click('#ts-edit');
    assert.deepEqual(await page.$$eval('#ts-args input', els => els.map(e => e.value)), [TO, '5']);

    // Clearing the function leaves the data, now typed by hand.
    await page.fill('#ts-sig', '');
    assert.equal(await page.isEditable('#ts-data'), true);
    assert.equal(await page.inputValue('#ts-data'), data);
    assert.equal(await visible('[data-field="ts-args"]'), false);
});

test('sign: the function list works from the keyboard', async () => {
    await env.goto('tx-sign.html');
    await page.focus('#ts-sig');
    await page.keyboard.type('weth dep');
    assert.equal(await page.getAttribute('#ts-sig', 'aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    assert.equal(await visible('#ts-sig-list'), false);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.textContent('#ts-sig-list .ts-option.active .ts-option-sig'), 'deposit()');
    await page.keyboard.press('Enter');
    assert.equal(await page.inputValue('#ts-sig'), 'deposit()');
    // No arguments to ask for, so the data is there at once.
    assert.equal(await visible('[data-field="ts-args"]'), false);
    assert.equal(await page.inputValue('#ts-data'), '0xd0e30db0');

    // Typed without argument names, a known function is still found.
    await page.fill('#ts-sig', 'approve(address,uint256)');
    assert.ok((await page.$$eval('#ts-sig-list .ts-option-sig', els => els.map(e => e.textContent)))
        .includes('approve(address spender, uint256 value)'));
});

test('sign: arguments of any typed signature are checked one by one', async () => {
    await env.goto('tx-sign.html');
    await page.fill('#ts-sig', 'settle(uint8 kind, bool final, bytes4 tag, uint256[] ids, (address who, uint256 amount) pay, string memo)');
    const error = async (i, v) => {
        await page.fill('#ts-arg-' + i, v);
        await page.press('#ts-arg-' + i, 'Tab');
        return page.textContent(`.ts-arg:nth-child(${i + 1}) .ts-error`);
    };
    assert.match(await error(0, '256'), /whole number/);
    assert.match(await error(0, '-1'), /whole number/);
    assert.equal(await error(0, '255'), '');
    assert.match(await error(1, 'yes'), /true or false/);
    assert.equal(await error(1, 'true'), '');
    assert.match(await error(2, '0x1234'), /hex/);
    assert.equal(await error(2, '0x12345678'), '');
    assert.match(await error(3, '1, 2'), /JSON/);
    assert.match(await error(3, '[1, 12345678901234567890]'), /quotes/);
    assert.equal(await error(3, '[1, "12345678901234567890"]'), '');
    assert.match(await error(4, `["${TO.slice(0, -1)}", 1]`), /does not fit/);
    assert.equal(await page.inputValue('#ts-data'), '', 'no data while an argument is wrong');
    assert.equal(await error(4, `["${TO}", "7"]`), '');

    const expected = await page.evaluate(to => new ethers.Interface(
        ['function settle(uint8,bool,bytes4,uint256[],(address,uint256),string)'])
        .encodeFunctionData('settle', [255, true, '0x12345678', [1n, 12345678901234567890n], [to, 7n], '']), TO);
    assert.equal(await page.inputValue('#ts-data'), expected);

    // Renaming an argument keeps what was typed.
    await page.fill('#ts-sig', 'settle(uint8 type, bool final, bytes4 tag, uint256[] ids, (address who, uint256 amount) pay, string memo)');
    assert.equal(await page.inputValue('#ts-arg-3'), '["1","12345678901234567890"]');
    assert.equal(await page.inputValue('#ts-data'), expected);

    // A deployment has no function: the bytecode is typed.
    await page.check('#ts-deploy');
    assert.equal(await visible('[data-field="ts-sig"]'), false);
    assert.equal(await visible('[data-field="ts-args"]'), false);
    assert.equal(await page.isEditable('#ts-data'), true);
});

test('sign: a signature can rename the arguments of a bundled function', async () => {
    await env.goto('tx-sign.html');
    const got = await page.evaluate(to => {
        const data = new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [to, 7n]);
        const names = sig => TxCore.decodeCalldata(data, sig).args.map(a => a.name);
        return [names(), names('approve(address,uint256)'), names('approve(address operator,uint256 tokenId)')];
    }, TO);
    assert.deepEqual(got, [['spender', 'value'], ['spender', 'value'], ['operator', 'tokenId']]);
});

test('sign: changing the unit keeps the amount', async () => {
    await env.goto('tx-sign.html');
    await page.fill('#ts-value', '0.25');
    await page.selectOption('#ts-value-unit', '9');
    assert.equal(await page.inputValue('#ts-value'), '250000000');
    await page.selectOption('#ts-value-unit', '18');
    assert.equal(await page.inputValue('#ts-value'), '0.25');
});

test('decode: EVM legacy transaction, from a link', async () => {
    await env.goto('tx-decode.html#raw=' + EIP155_RAW);
    const r = await rows('#td-out');
    assert.match(r.From, new RegExp(EIP155_ADDR));
    assert.equal(r['To address'], TO);
    assert.equal(r.Network, 'Ethereum (1)');
    assert.equal(r.Value, '1 ETH');
    assert.equal(r['Transaction hash'], await page.evaluate(h => ethers.keccak256(h), EIP155_RAW));
    assert.equal(await visible('#td-net-row'), false);
});

test('decode: EIP-7702 authorizations and EIP-4844 sidecars', async () => {
    await env.goto('tx-decode.html');
    const r = await page.evaluate(([pk, to]) => {
        const key = new ethers.SigningKey('0x' + pk);
        const b = n => ethers.toBeArray(n);
        const sig = digest => { const s = key.sign(digest); return [b(s.yParity), b(s.r), b(s.s)]; };
        const seal = (type, body) => {
            const signed = [...body, ...sig(ethers.keccak256(ethers.concat([type, ethers.encodeRlp(body)])))];
            return signed;
        };
        const hex = (type, list) => ethers.concat([type, ethers.encodeRlp(list)]);
        const auth = [b(1), to, b(7)];
        const set = seal('0x04', [b(1), b(0), b(1), b(2), b(50000), to, b(0), '0x', [],
            [[...auth, ...sig(ethers.keccak256(ethers.concat(['0x05', ethers.encodeRlp(auth)])))]]]);
        const blob = seal('0x03', [b(1), b(0), b(1), b(2), b(21000), to, b(0), '0x', [], b(3), ['0x01' + '00'.repeat(31)]]);
        const d4 = TxCore.decode(hex('0x04', set));
        const plain = TxCore.decode(hex('0x03', blob));
        const wrapped = TxCore.decode(hex('0x03', [blob, ['0x11'], ['0x22'], ['0x33']]));
        return {
            from4: d4.from, authority: d4.authorizationList[0].authority, nonce: String(d4.authorizationList[0].nonce),
            from3: plain.from, sameHash: plain.hash === wrapped.hash, sidecar: [plain.sidecar, wrapped.sidecar],
            fee: String(plain.maxFee),
        };
    }, [EIP155_PK, TO]);
    assert.deepEqual(r, {
        from4: EIP155_ADDR, authority: EIP155_ADDR, nonce: '7', from3: EIP155_ADDR,
        sameHash: true, sidecar: [false, true], fee: String(21000 * 2 + 131072 * 3),
    });
});

test('decode: Bitcoin genesis coinbase', async () => {
    await env.goto('tx-decode.html');
    await page.fill('#td-raw', GENESIS);
    const r = await rows('#td-out');
    assert.equal(r['Transaction ID'], '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
    assert.equal(r.Amount, '50 BTC');
    assert.equal(r.Type, 'P2PK');
    assert.match(r.Spends, /coinbase/);
    assert.ok(await visible('#td-net-row'));
});

test('decode: Bitcoin output addresses follow the selected network', async () => {
    await env.goto('tx-decode.html');
    // BIP173's example key hash, and the first BIP86 address's output key
    const out = await page.evaluate(() => ['mainnet', 'testnet'].map(n => [
        '0014751e76e8199196d454941c45d1b3a323f1433bd6',
        '5120a60869f0dbcf1dc659c9cecbaf8050135ea9e8cdc487053f1dc6880949dc684c',
    ].map(s => TxCore.describeOutput(s, TxCore.BTC_NETS[n]).address)));
    assert.deepEqual(out[0], [
        'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
        'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
    ]);
    assert.equal(out[1][0], 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx');
});

test('decode: broken input is explained instead of half-decoded', async () => {
    await env.goto('tx-decode.html');
    for (const [text, message] of [
        [EIP155_RAW.slice(0, -2), /cut off/],
        [EIP155_RAW + '00', /extra bytes/],
        [GENESIS.slice(0, -2), /ends early/],
        [GENESIS + '00', /extra bytes/],
        ['cHNidP8BAHUCAAAA', /PSBT/],
        ['hello', /non-hex/],
    ]) {
        await page.fill('#td-raw', text);
        assert.match(await page.textContent('#td-out .tx-callout.error'), message);
        assert.equal(await page.$('#td-out .tx-kv'), null);
    }
});

test('no page errors', () => assert.deepEqual(env.errors, []));
