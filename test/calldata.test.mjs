import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEnv } from './helpers.mjs';

const ADDR_A = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23';
const ADDR_B = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const TRANSFER_EVENT_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

let env;
before(async () => { env = await startEnv(); });
after(async () => { await env.close(); });

async function freshPage(file = 'calldata.html') {
    await env.goto(file);
    await env.page.evaluate(() => localStorage.clear());
    await env.goto(file);
}

const tab = name => env.page.click(`#cd-tabs button[data-tab="${name}"]`);
const texts = sel => env.page.$$eval(sel, els => els.map(e => e.textContent));
// The inputs in the list, in order. The empty one waiting above the list is not among them.
const names = () => env.page.$$eval('#cd-entries .cd-entry-name', els => els.map(e => e.value));
const blur = () => env.page.evaluate(() => document.activeElement && document.activeElement.blur());

// Set the source of the nth listed input. On a page with no inputs yet this types
// into the empty one above the list, which joins the list once the focus leaves it.
async function setSource(text, n = 0) {
    await tab('abi');
    const listed = await env.page.$$eval('#cd-entries .cd-entry', els => els.length);
    await env.page.fill(n < listed ? `#cd-entries .cd-entry:nth-child(${n + 1}) .cd-entry-src` : '#cd-new .cd-entry-src', text);
    await blur();
}

// Fill the empty input above the list.
async function addInput(text, name) {
    await tab('abi');
    if (name) await env.page.fill('#cd-new .cd-entry-name', name);
    await env.page.fill('#cd-new .cd-entry-src', text);
    await blur();
}

// Pick the nth listed member; its form opens in the pane on the right.
async function openMember(n, args = []) {
    await tab('encode');
    const members = await env.page.$$('.cd-member');
    await members[n].click();
    const inputs = await env.page.$$('#cd-enc-form input');
    for (let i = 0; i < args.length; i++) await inputs[i].fill(args[i]);
    return env.page.$('#cd-enc-form');
}
const encode = () => env.page.click('#cd-enc-form .btn-primary');
const encoded = () => env.page.$eval('#cd-enc-result .cd-log-hex', e => e.textContent);

async function decode(data, topics = '') {
    await tab('decode');
    await env.page.fill('#cd-dec-data', data);
    await env.page.fill('#cd-dec-topics', topics);
    await env.page.click('#btn-cd-decode');
}
// What the pane beside the decode form shows: the matched signature and each decoded argument set.
const decoded = async () => ({
    sig: await env.page.$eval('#cd-dec-result .cd-log-sig', e => e.textContent),
    args: (await texts('#cd-dec-result .cd-log-hex')).map(t => JSON.parse(t)),
    src: await texts('#cd-dec-result .cd-block-src'),
});
const decodeError = () => env.page.$eval('#cd-decode-error', e => e.textContent);
const calldataFor = (sig, args) => env.page.evaluate(([s, a]) => {
    const iface = new ethers.Interface(['function ' + s]);
    return iface.encodeFunctionData(iface.fragments[0], a);
}, [sig, args]);

test('plain signature lists a function and an event member', async () => {
    await freshPage();
    await setSource('transfer(address to, uint256 amount)');
    await tab('encode');
    assert.deepEqual(await texts('.cd-member .cd-member-kind'), ['fn', 'event']);
    assert.equal((await texts('.cd-member .cd-member-hash'))[0], '0xa9059cbb');

    // encode via the function member: the calldata appears under the form
    await openMember(0, [ADDR_A, '1000000000000000000']);
    assert.equal(await env.page.$eval('.cd-member.selected .cd-member-kind', e => e.textContent), 'fn');
    await encode();
    assert.equal(await encoded(), await calldataFor('transfer(address,uint256)', [ADDR_A, '1000000000000000000']));
    assert.deepEqual(await texts('#cd-enc-result .cd-log-block-title'), ['Function calldata']);
});

test('event signature with indexed args: single event member, correct topics', async () => {
    await freshPage();
    await setSource('Transfer(address indexed from, address indexed to, uint256 value)');
    await tab('encode');
    assert.deepEqual(await texts('.cd-member .cd-member-kind'), ['event']);

    const form = await openMember(0, [ADDR_A, ADDR_B, '1000']);
    assert.equal(await form.$$eval('.cd-arg-indexed', els => els.length), 2);
    // the form shows the full topic0
    assert.ok((await texts('#cd-enc-form .cd-member-meta .v')).includes(TRANSFER_EVENT_TOPIC0));

    await encode();
    const log = JSON.parse(await encoded());
    assert.equal(log.topics.length, 3);
    assert.equal(log.topics[0], TRANSFER_EVENT_TOPIC0);
    assert.equal(log.topics[1], '0x000000000000000000000000' + ADDR_A.slice(2).toLowerCase());
    assert.equal(log.topics[2], '0x000000000000000000000000' + ADDR_B.slice(2).toLowerCase());
    assert.equal(BigInt(log.data), 1000n);
});

test('decode: function calldata round-trips into the pane beside it', async () => {
    await freshPage();
    await setSource('transfer(address to, uint256 amount)');
    await tab('decode');
    assert.equal(await env.page.$eval('#cd-dec-empty', e => e.offsetParent !== null), true);

    await decode(await calldataFor('transfer(address,uint256)', [ADDR_A, '12345']));
    const d = await decoded();
    assert.equal(d.sig, 'transfer(address,uint256)');
    assert.deepEqual(d.args, [{ to: ADDR_A, amount: '12345' }]);
    assert.equal(await env.page.$eval('#cd-dec-empty', e => e.offsetParent !== null), false);
});

test('decode: event topics + data round-trip with indexed args', async () => {
    await freshPage();
    await setSource('Transfer(address indexed from, address indexed to, uint256 value)');
    const log = await env.page.evaluate(([a, b]) => {
        const iface = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
        return iface.encodeEventLog('Transfer', [a, b, 777n]);
    }, [ADDR_A, ADDR_B]);

    await decode(log.data, log.topics.join('\n'));
    const d = await decoded();
    assert.equal(d.sig, 'Transfer(address,address,uint256)');
    assert.deepEqual(d.args, [{ from: ADDR_A, to: ADDR_B, value: '777' }]);
    assert.equal(await env.page.$eval('#cd-dec-result .cd-member-kind', e => e.textContent), 'event');
});

test('several lines in one input: members list, filter, auto-match on decode', async () => {
    await freshPage();
    await setSource([
        'function transfer(address to, uint256 amount) returns (bool)',
        'function balanceOf(address owner) view returns (uint256)',
        'event Transfer(address indexed from, address indexed to, uint256 value)',
    ].join('\n'));
    await tab('encode');
    assert.deepEqual(await texts('.cd-member .cd-member-sig'),
        ['transfer(address,uint256)', 'balanceOf(address)', 'Transfer(address,address,uint256)']);

    // filter narrows the list (and its text is findable, unlike a <select>)
    const visible = () => env.page.$$eval('.cd-member', els =>
        els.filter(e => e.style.display !== 'none').map(e => e.querySelector('.cd-member-sig').textContent));
    await env.page.fill('#cd-member-filter', 'balance');
    assert.deepEqual(await visible(), ['balanceOf(address)']);
    // …and it finds a member by its selector too
    await env.page.fill('#cd-member-filter', '0xa9059cbb');
    assert.deepEqual(await visible(), ['transfer(address,uint256)']);
    await env.page.fill('#cd-member-filter', '');

    // decode balanceOf calldata — auto-matched by selector
    await decode(await calldataFor('balanceOf(address)', [ADDR_A]));
    assert.equal((await decoded()).sig, 'balanceOf(address)');
    assert.match(await env.page.$eval('#cd-decode-note', e => e.textContent), /Matched function/);
});

const MULTI_ABI = [
    'function transfer(address to, uint256 amount) returns (bool)',
    'function approve(address spender, uint256 amount) returns (bool)',
    'function balanceOf(address owner) view returns (uint256)',
    'event Transfer(address indexed from, address indexed to, uint256 value)',
    'event Approval(address indexed owner, address indexed spender, uint256 value)',
].join('\n');

async function abiPage(abi = MULTI_ABI) {
    await freshPage();
    await setSource(abi);
}

test('decode: 0x prefix and whitespace are optional, and the result goes to History', async () => {
    await abiPage();
    const calldata = await calldataFor('approve(address,uint256)', [ADDR_A, '12345']);

    // paste as copied off a block explorer: no 0x, wrapped across lines
    await decode(calldata.slice(2).replace(/(.{40})/g, '$1\n'));
    const d = await decoded();
    assert.equal(d.sig, 'approve(address,uint256)', 'must match by selector, not fall back to the first function');
    assert.deepEqual(d.args, [{ spender: ADDR_A, amount: '12345' }]);
    assert.match(await env.page.$eval('#cd-decode-note', e => e.textContent), /Matched function approve/);

    // History: one title per result, folded until clicked
    await tab('history');
    assert.equal(await env.page.$eval('#cd-log-count', e => e.textContent), '1');
    assert.equal(await env.page.$eval('.cd-log-item .cd-log-sig', e => e.textContent), 'approve(address,uint256)');
    assert.equal(await env.page.$eval('.cd-log-item .cd-log-body', e => e.offsetParent === null), true);
    await env.page.click('.cd-log-item .cd-log-head');
    assert.deepEqual(await texts('.cd-log-item .cd-log-block-title'), ['Decoded function call', 'Input calldata']);
    const blocks = await texts('.cd-log-item .cd-log-hex');
    assert.deepEqual(JSON.parse(blocks[0]), d.args[0]);
    assert.ok(await env.page.$$eval('.cd-log-item .cd-log-hex .tok-key', els => els.length) >= 2, 'decoded JSON is colored');
    assert.equal(blocks[1], calldata, 'input is normalized back to 0x-prefixed hex');
});

test('decode: event topics without 0x match by topic0, and log as an event', async () => {
    await abiPage();
    const log = await env.page.evaluate(([a, b]) =>
        new ethers.Interface(['event Approval(address indexed owner, address indexed spender, uint256 value)'])
            .encodeEventLog('Approval', [a, b, 999n]), [ADDR_A, ADDR_B]);

    await decode(log.data.slice(2), log.topics.map(t => t.slice(2)).join('\n'));
    const d = await decoded();
    assert.equal(d.sig, 'Approval(address,address,uint256)', 'must match by topic0, not fall back to the first event');
    assert.deepEqual(d.args, [{ owner: ADDR_A, spender: ADDR_B, value: '999' }]);

    await tab('history');
    await env.page.click('.cd-log-item .cd-log-head');
    assert.deepEqual(await texts('.cd-log-item .cd-log-block-title'), ['Decoded event log', 'Input log (topics + data)']);
});

test('decode: unmatched selector/topic0 with several definitions errors instead of guessing', async () => {
    await abiPage();

    await decode('0xdeadbeef' + '11'.repeat(64));
    assert.match(await decodeError(), /0xdeadbeef does not match any of the 3 functions/);
    assert.equal(await env.page.$eval('#cd-dec-result', e => e.children.length), 0);
    assert.equal(await env.page.$eval('#cd-log-count', e => e.textContent), '', 'a failed decode must not be logged');

    await decode('0x' + '00'.repeat(32), '0x' + 'ab'.repeat(32));
    assert.match(await decodeError(), /does not match any of the 2 events/);

    // malformed hex is reported as such
    await decode('0xa9059cb');
    assert.match(await decodeError(), /odd number of hex digits/);
    await decode('nothexatall');
    assert.match(await decodeError(), /not valid hex/);
});

test('well-known ABI picker: adds a named, folded input each time', async () => {
    await freshPage();

    const options = await env.page.$$eval('#cd-wellknown option', els => els.map(e => e.value));
    assert.deepEqual(options, ['', 'erc20', 'erc721', 'erc1155', 'weth9', 'safe', 'uniswap-v2-router', 'multisig']);

    await env.page.selectOption('#cd-wellknown', 'erc20');
    assert.equal(await env.page.$eval('#cd-entries .cd-entry:nth-child(1)', e => e.classList.contains('open')), false);
    assert.ok(await env.page.$eval('#cd-entries .cd-entry-name', e => e.value.length > 0), 'the input is named after the ABI');
    assert.equal(await env.page.$eval('#cd-wellknown', e => e.value), '', 'the picker resets, ready for another');
    await env.page.selectOption('#cd-wellknown', 'safe');
    await env.page.selectOption('#cd-wellknown', 'uniswap-v2-router');
    assert.equal(await env.page.$eval('#cd-defs-count', e => e.textContent), '3');
    assert.equal((await names()).length, 3);
    assert.equal(await env.page.$eval('#cd-new .cd-entry-src', e => e.value), '', 'the empty input stays above the list');

    await tab('encode');
    assert.equal(await env.page.$$eval('.cd-group', els => els.length), 3);
    const group = n => texts(`.cd-group:nth-child(${n}) .cd-member-sig`);
    const erc20 = await group(1);
    assert.ok(erc20.includes('transfer(address,uint256)'));
    assert.ok(erc20.includes('permit(address,address,uint256,uint256,uint8,bytes32,bytes32)'), 'erc20 should include ERC-2612 permit');
    assert.ok(erc20.includes('Transfer(address,address,uint256)'), 'erc20 should include the Transfer event');
    assert.ok((await group(2)).some(s => s.startsWith('execTransaction(')));
    assert.ok((await group(3)).some(s => s.startsWith('swapExactTokensForTokens(')));
});

test('an input reads JSON ABIs, build artifacts and Solidity-style lines; Format rewrites it', async () => {
    await freshPage();
    const sigs = () => texts('.cd-member-sig');
    await setSource('["function foo(uint256 a)","event Bar(address indexed x)"]');
    assert.equal(await env.page.$eval('#cd-entries .cd-entry-count', e => e.textContent), '1 fn · 1 event');

    await env.page.click('#cd-entries .cd-entry-tools button');
    const pretty = await env.page.$eval('#cd-entries .cd-entry-src', e => e.value);
    assert.ok(pretty.includes('\n  "function foo(uint256 a)"'), 'Format should indent');
    assert.deepEqual(await sigs(), ['foo(uint256)', 'Bar(address)'], 'members survive reformat');

    // a build artifact: the ABI sits under "abi"
    await setSource(JSON.stringify({ contractName: 'Token', abi: [
        { type: 'function', name: 'mint', inputs: [{ name: 'to', type: 'address' }], outputs: [], stateMutability: 'nonpayable' },
        { type: 'constructor', inputs: [] },
    ] }));
    assert.deepEqual(await sigs(), ['mint(address)']);

    // pasted out of an interface, keywords and semicolons included
    await setSource('interface IToken {\n    function burn(uint256 amount) external;\n    event Burned(address indexed who, uint256 amount);\n}');
    assert.deepEqual(await sigs(), ['burn(uint256)', 'Burned(address,uint256)']);
    assert.equal(await env.page.$eval('#cd-entries .cd-error', e => e.style.display), 'none');

    // one bad line is reported without losing the good ones
    await setSource('function ok(uint256 a)\nfunction broken(addres a)');
    assert.deepEqual(await sigs(), ['ok(uint256)']);
    assert.match(await env.page.$eval('#cd-entries .cd-error', e => e.textContent), /Cannot parse "function broken/);

    // the editor shows the same text, colored: keywords and types for signatures, keys and strings for JSON
    const painted = () => env.page.$eval('#cd-entries .cd-editor pre', e => ({
        text: e.textContent.trimEnd(),
        classes: [...new Set([...e.querySelectorAll('span')].map(x => x.className))].sort(),
    }));
    assert.deepEqual(await painted(), { text: 'function ok(uint256 a)\nfunction broken(addres a)', classes: ['tok-kw', 'tok-type'] });
    await setSource('[{"type":"function","name":"f","inputs":[],"anonymous":false}]');
    assert.deepEqual((await painted()).classes, ['tok-key', 'tok-lit', 'tok-str']);
    await setSource('<b>x</b>(uint256)');
    assert.equal((await painted()).text, '<b>x</b>(uint256)', 'markup in the source is shown as text');
    assert.equal(await env.page.$$eval('#cd-entries .cd-editor pre b', els => els.length), 0);
});

test('inputs: an empty one always waits above the list; groups, merged decoding, reload', async () => {
    await freshPage();
    assert.deepEqual(await names(), []);
    await env.page.fill('#cd-new .cd-entry-name', 'Token');
    await env.page.fill('#cd-new .cd-entry-src', 'function transfer(address to, uint256 amount)');
    assert.deepEqual(await names(), [], 'it stays put while it is being filled in');
    await blur();
    assert.deepEqual(await names(), ['Token'], 'and joins the list once the focus leaves it');
    assert.deepEqual(await env.page.$$eval('#cd-new .cd-entry-name, #cd-new .cd-entry-src', els => els.map(e => e.value)), ['', '']);
    await addInput('function approve(address spender, uint256 amount)\nfunction transfer(address to, uint256 amount)', 'Router');
    assert.deepEqual(await names(), ['Token', 'Router']);
    assert.equal(await env.page.$eval('#cd-defs-count', e => e.textContent), '2');

    await tab('encode');
    assert.deepEqual(await texts('.cd-group-name'), ['Token', 'Router']);
    assert.deepEqual(await texts('.cd-group-count'), ['1 fn', '2 fn']);
    assert.equal(await env.page.$eval('#cd-members-count', e => e.textContent), '3 fn');

    // approve lives only in the second input; transfer is the same definition in both
    await decode(await calldataFor('approve(address,uint256)', [ADDR_A, 7]));
    assert.deepEqual((await decoded()).src, ['Router']);
    await decode(await calldataFor('transfer(address,uint256)', [ADDR_A, 7]));
    assert.deepEqual((await decoded()).src, ['Token, Router'], 'a repeated definition is one match, not two');
    // the miss message counts distinct definitions across every input
    await decode('0xdeadbeef' + '11'.repeat(64));
    assert.match(await decodeError(), /any of the 2 functions/);

    // folding a group hides its members; the filter still reaches into it
    await tab('encode');
    await env.page.click('.cd-group:nth-child(2) .cd-group-head');
    const shown = () => env.page.$$eval('.cd-member', els => els.filter(e => e.offsetParent !== null).length);
    assert.equal(await shown(), 1);
    await env.page.fill('#cd-member-filter', 'approve');
    assert.equal(await shown(), 1);
    assert.equal(await env.page.$eval('.cd-group:nth-child(1)', e => e.style.display), 'none');
    await env.page.fill('#cd-member-filter', '');

    // collapse all / expand all
    await env.page.click('#btn-cd-fold-all');
    assert.equal(await shown(), 0);
    assert.equal(await env.page.$eval('#btn-cd-fold-all', e => e.textContent), 'Expand all');
    await env.page.click('#btn-cd-fold-all');
    assert.equal(await shown(), 3);
    await env.page.click('.cd-group:nth-child(1) .cd-group-head');

    // inputs, folds and the open tab come back after a reload
    await env.goto('calldata.html');
    assert.equal(await env.page.$eval('#cd-tabs button.active', e => e.dataset.tab), 'encode');
    assert.deepEqual(await env.page.$$eval('.cd-group', els => els.map(e => e.classList.contains('open'))), [false, true]);
    await tab('abi');
    assert.deepEqual(await names(), ['Token', 'Router']);

    // removing an input takes its group with it; the empty input cannot be removed
    await env.page.click('#cd-entries .cd-entry:nth-child(1) .cd-entry-remove');
    assert.deepEqual(await names(), ['Router']);
    assert.equal(await env.page.$eval('#cd-new .cd-entry-remove', e => e.style.visibility), 'hidden');
    await env.page.click('#cd-entries .cd-entry:nth-child(1) .cd-entry-remove');
    assert.deepEqual(await names(), []);
    await tab('encode');
    assert.equal(await env.page.$eval('#cd-members-none', e => e.offsetParent !== null), true);
});

test('encode pane: follows the selection, keeps typed arguments, goes with its definition', async () => {
    await freshPage();
    await setSource('function transfer(address to, uint256 amount)\nfunction burn(uint256 amount)');
    await tab('encode');
    assert.equal(await env.page.$eval('#cd-enc-empty', e => e.offsetParent !== null), true);

    await openMember(0, [ADDR_A, '42']);
    await encode();
    assert.ok((await encoded()).startsWith('0xa9059cbb'));

    // another member replaces the form and clears the previous result
    await openMember(1, ['9']);
    assert.equal(await env.page.$eval('#cd-enc-form .cd-form-title', e => e.textContent.includes('burn(uint256)')), true);
    assert.equal(await env.page.$eval('#cd-enc-result', e => e.children.length), 0);
    assert.equal(await env.page.$$eval('.cd-member.selected', els => els.length), 1);

    // coming back, what was typed is still there
    await openMember(0);
    assert.deepEqual(await env.page.$$eval('#cd-enc-form input', els => els.map(e => e.value)), [ADDR_A, '42']);

    // Enter in a field encodes; an empty argument is an error, not a result
    await env.page.press('#cd-enc-form input', 'Enter');
    assert.ok((await encoded()).startsWith('0xa9059cbb'));
    await env.page.fill('#cd-enc-form input', '');
    await encode();
    assert.match(await env.page.$eval('#cd-enc-form .cd-error', e => e.textContent), /is empty/);
    assert.equal(await env.page.$eval('#cd-enc-result', e => e.children.length), 0);

    // editing the ABI keeps the selection while its definition is still there…
    await setSource('function transfer(address to, uint256 amount)');
    await tab('encode');
    assert.equal(await env.page.$$eval('.cd-member.selected', els => els.length), 1);
    // …and empties the pane once it is gone
    await setSource('function other()');
    await tab('encode');
    assert.equal(await env.page.$eval('#cd-enc-form', e => e.children.length), 0);
    assert.equal(await env.page.$eval('#cd-enc-empty', e => e.offsetParent !== null), true);
});

test('definitions that share a hash but differ are both kept and both tried', async () => {
    await freshPage();
    await addInput('event Transfer(address indexed from, address indexed to, uint256 value)', 'ERC20');
    await addInput('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)', 'ERC721');
    await addInput('function transfer(address recipient, uint256 wad)\nfunction transfer(address to, uint256 amount)', 'Names');
    assert.equal(await env.page.$$eval('.cd-member', els => els.length), 4);

    // same topic0 either way; the number of topics says which definition a log follows
    const logs = await env.page.evaluate(([a, b]) => ({
        erc20: new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)'])
            .encodeEventLog('Transfer', [a, b, 5n]),
        erc721: new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)'])
            .encodeEventLog('Transfer', [a, b, 9n]),
    }), [ADDR_A, ADDR_B]);
    assert.equal(logs.erc20.topics[0], logs.erc721.topics[0]);
    await decode(logs.erc20.data, logs.erc20.topics.join('\n'));
    assert.deepEqual(await decoded(), { sig: 'Transfer(address,address,uint256)', args: [{ from: ADDR_A, to: ADDR_B, value: '5' }], src: ['ERC20'] });
    await decode(logs.erc721.data, logs.erc721.topics.join('\n'));
    assert.deepEqual(await decoded(), { sig: 'Transfer(address,address,uint256)', args: [{ from: ADDR_A, to: ADDR_B, tokenId: '9' }], src: ['ERC721'] });

    // same selector, different argument names: nothing tells them apart, so both are decoded
    await decode(await calldataFor('transfer(address,uint256)', [ADDR_A, 3]));
    const both = await decoded();
    assert.deepEqual(both.args, [{ recipient: ADDR_A, wad: '3' }, { to: ADDR_A, amount: '3' }]);
    assert.deepEqual(both.src, ['Names', 'Names']);
    assert.match(await env.page.$eval('#cd-decode-note', e => e.textContent), /2 definitions fit/);
});

test('history: encodes and decodes, newest first, opened one by one, kept across reloads', async () => {
    await abiPage();
    await openMember(0, [ADDR_A, '5']);
    await encode();
    await decode(await calldataFor('approve(address,uint256)', [ADDR_A, 1]));

    await tab('history');
    assert.deepEqual(await texts('.cd-log-item .cd-log-sig'), ['approve(address,uint256)', 'transfer(address,uint256)']);
    assert.deepEqual(await texts('.cd-log-item .cd-log-op'), ['Decoded', 'Encoded']);
    const open = () => env.page.$$eval('.cd-log-item', els => els.map(e => e.classList.contains('open')));
    assert.deepEqual(await open(), [false, false]);

    await env.page.click('.cd-log-item:nth-child(2) .cd-log-head');
    assert.deepEqual(await open(), [false, true]);
    assert.deepEqual(await texts('.cd-log-item:nth-child(2) .cd-log-block-title'), ['Function calldata', 'Arguments']);
    assert.deepEqual(JSON.parse((await texts('.cd-log-item:nth-child(2) .cd-log-hex'))[1]), { to: ADDR_A, amount: '5' });
    await env.page.click('.cd-log-item:nth-child(2) .cd-log-head');
    assert.deepEqual(await open(), [false, false]);

    await env.goto('calldata.html');
    assert.equal(await env.page.$$eval('.cd-log-item', els => els.length), 2);
    await env.page.click('#btn-cd-clear-log');
    assert.equal(await env.page.$$eval('.cd-log-item', els => els.length), 0);
    assert.equal(await env.page.$eval('#cd-log-count', e => e.textContent), '');
});

test('import / export: copies every input with its name, pasting appends', async () => {
    await freshPage();
    await env.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await addInput('transfer(address to, uint256 amount)', 'Token');
    await addInput('[{"type":"event","name":"Ping","inputs":[{"name":"n","type":"uint256","indexed":false}],"anonymous":false}]', 'Pinger');

    await env.page.click('#btn-cd-io');
    await env.page.click('#btn-cd-io-copy');
    const exported = await env.page.evaluate(() => navigator.clipboard.readText());
    const parsed = JSON.parse(exported);
    assert.deepEqual(parsed.map(e => e.name), ['Token', 'Pinger'], 'the empty input is not exported');
    assert.equal(parsed[0].source, 'transfer(address to, uint256 amount)');
    assert.equal(parsed[1].source[0].name, 'Ping', 'a JSON source is embedded as JSON, not as an escaped string');

    // pasting the very same export adds nothing
    await env.page.fill('#cd-io-in', exported);
    await env.page.click('#btn-cd-io-append');
    assert.match(await env.page.$eval('#cd-io-error', e => e.textContent), /already present/);
    // garbage is refused, and says why
    await env.page.fill('#cd-io-in', 'not an abi(');
    await env.page.click('#btn-cd-io-append');
    assert.match(await env.page.$eval('#cd-io-error', e => e.textContent), /Cannot parse/);

    // an export with other inputs is appended after the existing ones
    await env.page.fill('#cd-io-in', JSON.stringify([
        { name: 'Vault', source: 'function deposit(uint256 assets)\nfunction withdraw(uint256 assets)' },
        { name: 'Token', source: 'transfer(address to, uint256 amount)' },
    ]));
    await env.page.click('#btn-cd-io-append');
    assert.equal(await env.page.$eval('#cd-io', e => e.open), false);
    assert.deepEqual(await names(), ['Token', 'Pinger', 'Vault']);

    // a bare ABI or artifact becomes one new input, named from the artifact when it can be
    await env.page.click('#btn-cd-io');
    assert.equal(await env.page.$eval('#cd-io-in', e => e.value), '', 'the paste box starts empty each time');
    await env.page.fill('#cd-io-in', JSON.stringify({ contractName: 'Oracle', abi: ['function price() view returns (uint256)'] }));
    await env.page.click('#btn-cd-io-append');
    assert.deepEqual(await names(), ['Token', 'Pinger', 'Vault', 'Oracle']);
    assert.equal(await env.page.$eval('.cd-group:nth-child(4) .cd-member-sig', e => e.textContent), 'price()');

    // the merged ABI holds each distinct fragment once
    await env.page.click('#btn-cd-copy-merged');
    const merged = JSON.parse(await env.page.evaluate(() => navigator.clipboard.readText()));
    assert.deepEqual(merged.map(f => f.type + ' ' + f.name),
        ['function transfer', 'event transfer', 'event Ping', 'function deposit', 'function withdraw', 'function price']);
});

test('embedded abis.js matches the abi/ source files (when present)', async (t) => {
    const { readFile, readdir } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const ROOT = new URL('..', import.meta.url).pathname;
    let files;
    try {
        files = (await readdir(join(ROOT, 'abi'))).filter(f => f.endsWith('.json'));
    } catch (e) {
        t.skip('abi/ source folder not present (untracked)');
        return;
    }
    await env.goto('calldata.html');
    const embedded = await env.page.evaluate(() =>
        Object.fromEntries(window.WELLKNOWN_ABIS.map(e => [e.key, e.abi])));
    for (const f of files) {
        const key = f.replace(/\.json$/, '');
        const src = JSON.parse(await readFile(join(ROOT, 'abi', f), 'utf8'));
        assert.deepEqual(embedded[key], src, `abis.js is stale for ${f} — run node scripts/embed-abis.mjs`);
    }
});

test('errors: bad signature, selector mismatch warning', async () => {
    await freshPage();
    await setSource('transfer(addres to)');
    assert.match(await env.page.$eval('#cd-entries .cd-error', e => e.textContent), /Cannot parse/);
    assert.equal(await env.page.$$eval('.cd-member', els => els.length), 0);

    // with a single definition, a mismatching selector still decodes, but warns
    await setSource('transfer(address to, uint256 amount)');
    await decode(await calldataFor('approve(address,uint256)', [ADDR_A, 5]));
    assert.match(await env.page.$eval('#cd-decode-note', e => e.textContent), /does not match/);
    assert.deepEqual((await decoded()).args, [{ to: ADDR_A, amount: '5' }]);

    // nothing defined at all
    await setSource('');
    await decode('0xa9059cbb');
    assert.match(await decodeError(), /No function definition/);
});

test('the form copies the fragment as a JSON ABI', async () => {
    await freshPage();
    await env.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await setSource('transfer(address to, uint256 amount)');
    const readAbi = async (n) => {
        const form = await openMember(n);
        await (await form.$('.cd-member-meta button:nth-of-type(2)')).click();
        return JSON.parse(await env.page.evaluate(() => navigator.clipboard.readText()));
    };

    const fn = await readAbi(0);
    assert.equal(fn.length, 1);
    assert.equal(fn[0].type, 'function');
    assert.equal(fn[0].name, 'transfer');
    assert.deepEqual(fn[0].inputs.map(i => [i.name, i.type]), [['to', 'address'], ['amount', 'uint256']]);
    // the copied ABI encodes to the selector shown on the member
    const selector = await env.page.evaluate(abi => new ethers.Interface(abi).getFunction('transfer').selector, fn);
    assert.equal(selector, '0xa9059cbb');

    const ev = await readAbi(1);
    assert.equal(ev[0].type, 'event');
    assert.equal(ev[0].name, 'transfer');
});

test('no page errors', () => {
    assert.deepEqual(env.errors, []);
});
