/* ============================================================
   LocalUtil — raw transactions
   Decoding of EVM and Bitcoin raw transactions, parsing of the
   transaction form, and the rows both transaction pages render.
   Needs ethers (vendor/ethers.umd.min.js); abis.js is optional.
   ============================================================ */
window.TxCore = (() => {
    // In the order they are suggested; any other chain ID can still be typed.
    const CHAINS = new Map([
        ['1', ['Ethereum', 'ETH']],
        ['137', ['Polygon', 'POL']],
        ['56', ['BNB Smart Chain', 'BNB']],
        ['8217', ['Kaia', 'KAIA']],
        ['8453', ['Base', 'ETH']],
        ['43114', ['Avalanche C-Chain', 'AVAX']],
        ['2355', ['Silicon', 'ETH']],
        ['11155111', ['Sepolia Testnet', 'ETH']],
        ['1001', ['Kaia Testnet (Kairos)', 'KAIA']],
    ]);
    const chainName = id => (CHAINS.get(String(id)) || [])[0] || '';
    const chainSymbol = id => (CHAINS.get(String(id)) || [])[1] || '';

    // --- Hex -------------------------------------------------------------
    function cleanHex(text) {
        const s = String(text || '').replace(/[\s"'`]+/g, '').replace(/^0x/i, '').toLowerCase();
        if (!s) throw new Error('Enter a raw transaction.');
        if (s.startsWith('70736274ff') || s.startsWith('chnidp')) {
            throw new Error('This is a PSBT, not a raw transaction. Finalize and extract it first.');
        }
        if (!/^[0-9a-f]+$/.test(s)) throw new Error('The input contains non-hex characters.');
        if (s.length % 2) throw new Error('The hex has an odd number of characters — it is probably cut off.');
        return s;
    }

    // An EVM transaction is an RLP list (first byte ≥ 0xc0), or a type byte
    // followed by one. A Bitcoin one starts with a little-endian version, so
    // its second byte is never that high.
    function detect(hex) {
        const a = parseInt(hex.slice(0, 2), 16);
        const b = parseInt(hex.slice(2, 4), 16);
        return a >= 0xc0 || (a < 0x80 && b >= 0xc0) ? 'evm' : 'btc';
    }

    function decode(text) {
        const hex = cleanHex(text);
        return detect(hex) === 'evm' ? decodeEvm(hex) : decodeBtc(hex);
    }

    // --- EVM -------------------------------------------------------------
    const EVM_TYPES = {
        0: { name: 'Legacy', fields: ['nonce', 'gasPrice', 'gasLimit', 'to', 'value', 'data'] },
        1: { name: 'EIP-2930', fields: ['chainId', 'nonce', 'gasPrice', 'gasLimit', 'to', 'value', 'data', 'accessList'] },
        2: { name: 'EIP-1559', fields: ['chainId', 'nonce', 'maxPriorityFeePerGas', 'maxFeePerGas', 'gasLimit', 'to', 'value', 'data', 'accessList'] },
        3: { name: 'EIP-4844', fields: ['chainId', 'nonce', 'maxPriorityFeePerGas', 'maxFeePerGas', 'gasLimit', 'to', 'value', 'data', 'accessList', 'maxFeePerBlobGas', 'blobVersionedHashes'] },
        4: { name: 'EIP-7702', fields: ['chainId', 'nonce', 'maxPriorityFeePerGas', 'maxFeePerGas', 'gasLimit', 'to', 'value', 'data', 'accessList', 'authorizationList'] },
    };
    const BLOB_GAS = 131072n;

    function rlpInt(hex) {
        if (typeof hex !== 'string') throw new Error('A number field holds a list.');
        if (hex.length > 66) throw new Error('A number field is longer than 32 bytes.');
        if (/^0x00/.test(hex)) throw new Error('A number field has leading zeros, which nodes reject.');
        return hex === '0x' ? 0n : BigInt(hex);
    }
    function rlpAddress(hex, optional) {
        if (optional && hex === '0x') return null;
        if (typeof hex !== 'string' || hex.length !== 42) throw new Error('An address field is not 20 bytes.');
        return ethers.getAddress(hex);
    }
    function rlpList(v) {
        if (!Array.isArray(v)) throw new Error('A list field holds a plain value.');
        return v;
    }
    function rlpBytes(v) {
        if (typeof v !== 'string') throw new Error('A bytes field holds a list.');
        return v;
    }

    // null when the signature does not recover (r / s out of range, or high s)
    function recover(digest, r, s, yParity) {
        try {
            return ethers.recoverAddress(digest, {
                r: ethers.toBeHex(r, 32), s: ethers.toBeHex(s, 32), v: 27 + Number(yParity),
            });
        } catch (e) { return null; }
    }

    function parseField(name, v) {
        if (name === 'to') return rlpAddress(v, true);
        if (name === 'data') return rlpBytes(v);
        if (name === 'blobVersionedHashes') return rlpList(v).map(rlpBytes);
        if (name === 'accessList') {
            return rlpList(v).map(e => ({ address: rlpAddress(rlpList(e)[0]), storageKeys: rlpList(e[1]).map(rlpBytes) }));
        }
        if (name === 'authorizationList') {
            return rlpList(v).map(e => {
                if (rlpList(e).length !== 6) throw new Error('An authorization entry does not have 6 fields.');
                const digest = ethers.keccak256(ethers.concat(['0x05', ethers.encodeRlp(e.slice(0, 3))]));
                return {
                    chainId: rlpInt(e[0]), address: rlpAddress(e[1]), nonce: rlpInt(e[2]),
                    authority: recover(digest, rlpInt(e[4]), rlpInt(e[5]), rlpInt(e[3])),
                };
            });
        }
        return rlpInt(v);
    }

    function decodeEvm(hex) {
        const typed = parseInt(hex.slice(0, 2), 16) < 0xc0;
        const type = typed ? parseInt(hex.slice(0, 2), 16) : 0;
        const spec = EVM_TYPES[type];
        if (!spec || (typed && type === 0)) throw new Error('Unknown EVM transaction type.');
        const payload = '0x' + (typed ? hex.slice(2) : hex);
        let list;
        try { list = ethers.decodeRlp(payload); }
        catch (e) { throw new Error('The RLP data is malformed — the transaction is probably cut off or has extra bytes.'); }
        if (ethers.encodeRlp(list) !== payload) throw new Error('The RLP encoding is not canonical, which nodes reject.');

        // A blob transaction on its way to the mempool wraps the signed body
        // together with its blobs; the hash covers the body alone.
        const sidecar = type === 3 && Array.isArray(list[0]);
        if (sidecar) list = list[0];

        const n = spec.fields.length;
        const extra = list.length - n;
        if (extra !== 3 && extra !== 0) throw new Error('The transaction has the wrong number of fields for its type.');

        const tx = { kind: 'evm', type, typeName: spec.name, sidecar, chainId: null };
        spec.fields.forEach((name, i) => { tx[name] = parseField(name, list[i]); });

        let sigFields = null;
        if (extra === 3) {
            const [v, r, s] = list.slice(n).map(rlpInt);
            if (typed) {
                if (v > 1n) throw new Error('The signature parity must be 0 or 1.');
                sigFields = { v, r, s, yParity: v };
            } else if (r === 0n && s === 0n) {
                tx.chainId = v; // unsigned EIP-155 form: [..., chainId, 0, 0]
            } else if (v === 27n || v === 28n) {
                sigFields = { v, r, s, yParity: v - 27n };
            } else if (v >= 35n) {
                tx.chainId = (v - 35n) / 2n;
                sigFields = { v, r, s, yParity: (v - 35n) % 2n };
            } else {
                throw new Error('The signature v value is not valid.');
            }
        }

        const body = list.slice(0, n);
        const prefix = typed ? [ethers.toBeHex(type, 1)] : [];
        if (!typed && tx.chainId !== null) body.push(ethers.toBeArray(tx.chainId), '0x', '0x');
        tx.signingHash = ethers.keccak256(ethers.concat([...prefix, ethers.encodeRlp(body)]));
        tx.signed = !!sigFields;
        tx.from = null;
        if (sigFields) {
            Object.assign(tx, { v: sigFields.v, r: ethers.toBeHex(sigFields.r, 32), s: ethers.toBeHex(sigFields.s, 32) });
            tx.from = recover(tx.signingHash, sigFields.r, sigFields.s, sigFields.yParity);
            tx.hash = ethers.keccak256(ethers.concat([...prefix, ethers.encodeRlp(list)]));
        }
        tx.size = hex.length / 2;
        tx.maxFee = tx.gasLimit * (type >= 2 ? tx.maxFeePerGas : tx.gasPrice)
            + (type === 3 ? BLOB_GAS * BigInt(tx.blobVersionedHashes.length) * tx.maxFeePerBlobGas : 0n);
        tx.creates = !tx.to && tx.from ? ethers.getCreateAddress({ from: tx.from, nonce: tx.nonce }) : null;
        return tx;
    }

    // --- Calldata ----------------------------------------------------------
    let bySelector = null;
    function bundledFragment(selector) {
        if (!bySelector) {
            bySelector = new Map();
            (window.WELLKNOWN_ABIS || []).forEach(({ abi }) => {
                new ethers.Interface(abi).forEachFunction(f => {
                    if (!bySelector.has(f.selector)) bySelector.set(f.selector, f);
                });
            });
        }
        return bySelector.get(selector) || null;
    }

    // null unless the arguments encode back to exactly the same bytes, so
    // trailing or non-standard data never goes unmentioned
    function decodeArgs(fragment, data) {
        try {
            const iface = new ethers.Interface([fragment]);
            const args = iface.decodeFunctionData(fragment, data);
            return iface.encodeFunctionData(fragment, args) === data.toLowerCase() ? args : null;
        } catch (e) { return null; }
    }

    // A typed signature such as "transfer(address to, uint256)", checked
    // against the calldata it is meant to describe
    function parseSignature(text) {
        try { return ethers.FunctionFragment.from('function ' + text.trim().replace(/^function\s+/, '').replace(/;$/, '')); }
        catch (e) { throw new Error('Enter a function signature such as transfer(address to, uint256 amount).'); }
    }
    function matchSignature(text, data) {
        const fragment = parseSignature(text);
        if (fragment.selector !== data.slice(0, 10).toLowerCase()) throw new Error('This signature does not match the function selector in the data.');
        if (!decodeArgs(fragment, data)) throw new Error('The data does not decode with the arguments of this signature.');
        return fragment;
    }
    const formatSignature = f => f.name + '(' + f.inputs.map(p => p.format('full')).join(', ') + ')';

    // The bundled functions a transaction can call, as [{ fragment, source }].
    // The same function under other argument names is listed once per naming.
    let callable = null;
    function bundledFunctions() {
        if (!callable) {
            const seen = new Set();
            callable = [];
            (window.WELLKNOWN_ABIS || []).forEach(({ abi, name }) => {
                new ethers.Interface(abi).forEachFunction(fragment => {
                    const text = formatSignature(fragment);
                    if (fragment.constant || seen.has(text)) return;
                    seen.add(text);
                    callable.push({ fragment, source: name });
                });
            });
        }
        return callable;
    }

    // signature: optional, and ignored when it does not match. A bundled
    // definition decides the function; the signature may name its arguments.
    function decodeCalldata(data, signature) {
        if (!data || data.length < 10) return null;
        let given = null;
        try { if (signature) given = matchSignature(signature, data); } catch (e) { /* ignored */ }
        const bundled = bundledFragment(data.slice(0, 10).toLowerCase());
        const usable = bundled && decodeArgs(bundled, data) ? bundled : null;
        const fragment = given && (!usable || given.format('sighash') === usable.format('sighash')) ? given : usable;
        if (!fragment) return null;
        const args = decodeArgs(fragment, data);
        const show = v => Array.isArray(v) ? '[' + Array.from(v, show).join(', ') + ']' : String(v);
        return {
            signature: fragment.format('sighash'),
            args: fragment.inputs.map((p, i) => ({
                name: p.name || (usable && usable.inputs[i].name) || String(i), type: p.type, value: show(args[i]),
            })),
        };
    }

    // --- Bitcoin -----------------------------------------------------------
    const BTC_NETS = {
        mainnet: { p2pkh: 0x00, p2sh: 0x05, hrp: 'bc' },
        testnet: { p2pkh: 0x6f, p2sh: 0xc4, hrp: 'tb' },
        regtest: { p2pkh: 0x6f, p2sh: 0xc4, hrp: 'bcrt' },
    };

    const sha256d = hex => ethers.sha256(ethers.sha256(hex));
    const hash160 = hex => ethers.ripemd160(ethers.sha256(hex));
    const reverseHex = hex => (hex.match(/../g) || []).reverse().join('');

    function base58check(version, payloadHex) {
        const body = ethers.toBeHex(version, 1) + payloadHex;
        const full = body + sha256d(body).slice(2, 10);
        const zeros = full.slice(2).match(/^(00)*/)[0].length / 2;
        return '1'.repeat(zeros) + ethers.encodeBase58(full);
    }

    const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
    function bech32Polymod(values) {
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        let chk = 1;
        for (const v of values) {
            const b = chk >>> 25;
            chk = ((chk & 0x1ffffff) << 5) ^ v;
            for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i];
        }
        return chk;
    }
    function segwitAddress(hrp, witver, programHex) {
        const data = [witver];
        let acc = 0, bits = 0;
        for (const b of ethers.getBytes('0x' + programHex)) {
            acc = ((acc << 8) | b) & 0xfff; bits += 8;
            while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); }
        }
        if (bits) data.push((acc << (5 - bits)) & 31);
        const codes = Array.from(hrp, c => c.charCodeAt(0));
        const polymod = bech32Polymod([...codes.map(c => c >> 5), 0, ...codes.map(c => c & 31), ...data, 0, 0, 0, 0, 0, 0])
            ^ (witver === 0 ? 1 : 0x2bc830a3);
        for (let i = 0; i < 6; i++) data.push((polymod >> (5 * (5 - i))) & 31);
        return hrp + '1' + data.map(d => B32[d]).join('');
    }

    const OPS = {
        0x4f: 'OP_1NEGATE', 0x61: 'OP_NOP', 0x63: 'OP_IF', 0x64: 'OP_NOTIF', 0x67: 'OP_ELSE', 0x68: 'OP_ENDIF',
        0x69: 'OP_VERIFY', 0x6a: 'OP_RETURN', 0x73: 'OP_IFDUP', 0x74: 'OP_DEPTH', 0x75: 'OP_DROP', 0x76: 'OP_DUP',
        0x7c: 'OP_SWAP', 0x82: 'OP_SIZE', 0x87: 'OP_EQUAL', 0x88: 'OP_EQUALVERIFY', 0xa6: 'OP_RIPEMD160',
        0xa8: 'OP_SHA256', 0xa9: 'OP_HASH160', 0xaa: 'OP_HASH256', 0xac: 'OP_CHECKSIG', 0xad: 'OP_CHECKSIGVERIFY',
        0xae: 'OP_CHECKMULTISIG', 0xaf: 'OP_CHECKMULTISIGVERIFY', 0xb1: 'OP_CHECKLOCKTIMEVERIFY',
        0xb2: 'OP_CHECKSEQUENCEVERIFY', 0xba: 'OP_CHECKSIGADD',
    };
    // [{ op, data }] — null when a push runs past the end of the script
    function scriptChunks(hex) {
        const b = hex.match(/../g) || [];
        const chunks = [];
        for (let i = 0; i < b.length;) {
            const op = parseInt(b[i++], 16);
            let len = null;
            if (op >= 1 && op <= 75) len = op;
            else if (op >= 76 && op <= 78) {
                const width = 1 << (op - 76);
                if (i + width > b.length) return null;
                len = parseInt(b.slice(i, i + width).reverse().join(''), 16);
                i += width;
            }
            if (len === null) { chunks.push({ op, data: null }); continue; }
            if (i + len > b.length) return null;
            chunks.push({ op, data: b.slice(i, i + len).join('') });
            i += len;
        }
        return chunks;
    }
    function scriptAsm(hex) {
        const chunks = scriptChunks(hex);
        if (!chunks) return '';
        return chunks.map(({ op, data }) => {
            if (data !== null) return data;
            if (op === 0) return 'OP_0';
            if (op >= 0x51 && op <= 0x60) return 'OP_' + (op - 0x50);
            return OPS[op] || 'OP_UNKNOWN_' + op.toString(16);
        }).join(' ');
    }

    function describeOutput(script, net) {
        let m;
        if ((m = script.match(/^76a914(.{40})88ac$/))) return { type: 'P2PKH', address: base58check(net.p2pkh, m[1]) };
        if ((m = script.match(/^a914(.{40})87$/))) return { type: 'P2SH', address: base58check(net.p2sh, m[1]) };
        if ((m = script.match(/^0014(.{40})$/))) return { type: 'P2WPKH', address: segwitAddress(net.hrp, 0, m[1]) };
        if ((m = script.match(/^0020(.{64})$/))) return { type: 'P2WSH', address: segwitAddress(net.hrp, 0, m[1]) };
        if ((m = script.match(/^5120(.{64})$/))) return { type: 'P2TR', address: segwitAddress(net.hrp, 1, m[1]) };
        if (/^(21.{66}|41.{130})ac$/.test(script)) return { type: 'P2PK', address: null };
        if (script.startsWith('6a')) {
            const pushed = (scriptChunks(script.slice(2)) || []).map(c => c.data || '').join('');
            let text = null;
            try {
                const s = ethers.toUtf8String('0x' + pushed);
                if (s && !/[\u0000-\u0008\u000e-\u001f\u007f]/.test(s)) text = s;
            } catch (e) { /* binary payload */ }
            return { type: 'OP_RETURN', address: null, text };
        }
        const chunks = scriptChunks(script);
        if (chunks && chunks.length > 3 && chunks[chunks.length - 1].op === 0xae) return { type: 'Multisig', address: null };
        return { type: 'Non-standard', address: null };
    }

    // The spent output is not part of the transaction, but a single-key input
    // reveals the public key, and with it the address it spends from.
    function inputAddress(input, net) {
        const isPub = h => /^0[23].{64}$/.test(h) || /^04.{128}$/.test(h);
        const w = input.witness;
        if (w.length === 2 && w[1].length === 66 && isPub(w[1])) {
            const keyHash = hash160('0x' + w[1]).slice(2);
            if (!input.script) return segwitAddress(net.hrp, 0, keyHash);
            if (input.script === '160014' + keyHash) return base58check(net.p2sh, hash160('0x0014' + keyHash).slice(2));
        }
        if (!w.length && input.script) {
            const c = scriptChunks(input.script);
            if (c && c.length === 2 && c[1].data && isPub(c[1].data)) return base58check(net.p2pkh, hash160('0x' + c[1].data).slice(2));
        }
        return null;
    }

    function decodeBtc(hex) {
        let pos = 0;
        const take = bytes => {
            const end = pos + bytes * 2;
            if (end > hex.length) throw new Error('The transaction ends early — it is probably cut off, or not a Bitcoin transaction.');
            const out = hex.slice(pos, end);
            pos = end;
            return out;
        };
        const uint = bytes => BigInt('0x' + reverseHex(take(bytes)));
        const varint = () => {
            const n = Number(uint(1));
            return n < 0xfd ? n : Number(uint(n === 0xfd ? 2 : n === 0xfe ? 4 : 8));
        };
        const blob = () => take(varint());

        const version = Number(BigInt.asIntN(32, uint(4)));
        const segwit = hex.slice(pos, pos + 4) === '0001';
        if (segwit) take(2);
        const coreStart = pos;
        const inputs = [], outputs = [];
        for (let i = varint(); i > 0; i--) {
            const txid = reverseHex(take(32));
            const vout = Number(uint(4));
            inputs.push({ txid, vout, script: blob(), sequence: Number(uint(4)), witness: [], coinbase: /^0+$/.test(txid) && vout === 0xffffffff });
        }
        for (let i = varint(); i > 0; i--) outputs.push({ value: uint(8), script: blob() });
        const core = hex.slice(coreStart, pos);
        if (segwit) inputs.forEach(input => { for (let i = varint(); i > 0; i--) input.witness.push(blob()); });
        const lockHex = take(4);
        if (pos !== hex.length) throw new Error('There are extra bytes after the end of the transaction.');
        if (!inputs.length || !outputs.length) throw new Error('A Bitcoin transaction needs at least one input and one output.');

        const stripped = hex.slice(0, 8) + core + lockHex;
        const size = hex.length / 2;
        const weight = (stripped.length / 2) * 3 + size;
        const locktime = parseInt(reverseHex(lockHex), 16);
        return {
            kind: 'btc', version, segwit, inputs, outputs, locktime, size, weight,
            vsize: Math.ceil(weight / 4),
            txid: reverseHex(sha256d('0x' + stripped).slice(2)),
            wtxid: reverseHex(sha256d('0x' + hex).slice(2)),
            total: outputs.reduce((sum, o) => sum + o.value, 0n),
            signed: inputs.every(i => i.script || i.witness.length),
            rbf: inputs.some(i => i.sequence < 0xfffffffe),
            locktimeActive: locktime > 0 && inputs.some(i => i.sequence !== 0xffffffff),
        };
    }

    // --- Form values -------------------------------------------------------
    // Non-negative integer, decimal or 0x hex
    function parseInteger(text) {
        const s = String(text).trim();
        if (!/^(\d+|0x[0-9a-f]+)$/i.test(s)) throw new Error('Enter a whole number.');
        return BigInt(s);
    }
    function parseAmount(text, decimals) {
        const s = String(text).trim();
        if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) throw new Error('Enter a plain decimal number.');
        const [whole, frac = ''] = s.split('.');
        if (frac.replace(/0+$/, '').length > decimals) throw new Error('Too many decimal places for this unit.');
        return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac.slice(0, decimals).padEnd(decimals, '0')) || '0');
    }
    function formatAmount(value, decimals) {
        const s = ethers.formatUnits(value, decimals);
        return s.replace(/\.0$/, '');
    }

    // --- Rendering ---------------------------------------------------------
    function el(tag, className, text) {
        const e = document.createElement(tag);
        if (className) e.className = className;
        if (text !== undefined) e.textContent = text;
        return e;
    }
    function copyButton(getValue) {
        const btn = el('button', 'btn btn-small', 'Copy');
        btn.type = 'button';
        btn.addEventListener('click', () => {
            navigator.clipboard.writeText(getValue())
                .then(() => window.showToast('Copied to clipboard'))
                .catch(() => window.showToast('Copy failed', true));
        });
        return btn;
    }
    // Values are transaction data and are never translated; a note is UI text.
    function row(key, value, opts = {}) {
        const r = el('div', 'tx-kv');
        r.appendChild(el('div', 'tx-kv-key', key));
        const v = el('div', 'tx-kv-val');
        if (value !== '' && value !== null && value !== undefined) {
            const span = el('span', 'tx-kv-data', String(value));
            span.setAttribute('data-i18n-skip', '');
            v.appendChild(span);
        }
        if (opts.note) v.appendChild(el('span', 'tx-kv-note', opts.note));
        r.appendChild(v);
        if (opts.copy) r.appendChild(copyButton(() => String(value)));
        return r;
    }
    function callout(kind, text) { return el('div', 'tx-callout ' + kind, text); }

    function calldataRows(data, signature) {
        if (data === '0x') return [row('Data', '', { note: 'Empty' })];
        const rows = [];
        const call = decodeCalldata(data, signature);
        if (call) {
            rows.push(row('Function', call.signature));
            call.args.forEach(a => {
                const r = row('', a.value, { copy: true });
                const key = r.querySelector('.tx-kv-key');
                key.textContent = a.name + ' (' + a.type + ')';
                key.setAttribute('data-i18n-skip', '');
                key.classList.add('tx-kv-arg');
                rows.push(r);
            });
        } else {
            rows.push(row('Function', data.slice(0, 10), { note: 'Unknown function — check the calldata yourself.' }));
        }
        rows.push(row('Data', data, { copy: true }));
        return rows;
    }

    return {
        chainName, chainSymbol, CHAINS, BTC_NETS, decode, decodeCalldata, parseSignature, matchSignature, formatSignature, bundledFunctions,
        describeOutput, inputAddress, scriptAsm,
        parseInteger, parseAmount, formatAmount,
        el, row, callout, copyButton, calldataRows,
    };
})();
