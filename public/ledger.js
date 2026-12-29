/* ============================================================
   LocalUtil — Ledger over WebHID
   Talks to the Ethereum app on a Ledger device directly: APDUs as
   described in LedgerHQ/app-ethereum doc/apdu.md, split into the
   64-byte HID packets every Ledger uses. No network access.
   Needs ethers (vendor/ethers.umd.min.js).
   ============================================================ */
window.LedgerEth = (() => {
    const VENDOR_ID = 0x2c97;
    const USAGE_PAGE = 0xffa0; // the APDU interface; the device also exposes others
    const PACKET = 64;
    const TAG_APDU = 0x05;
    const MAX_DATA = 255;

    const STATUS = {
        0x5515: 'The Ledger is locked. Unlock it and try again.',
        0x6982: 'The Ledger is locked. Unlock it and try again.',
        0x6985: 'Rejected on the Ledger.',
        0x6a80: 'The Ledger refused this transaction. For a contract call, turn on Blind signing in the settings of the Ethereum app, then try again.',
        0x6984: 'The Ledger refused this transaction. For a contract call, turn on Blind signing in the settings of the Ethereum app, then try again.',
        0x6501: 'The Ethereum app on the Ledger does not support this transaction type. Update the app.',
        0x6511: 'Open the Ethereum app on the Ledger and try again.',
        0x6d00: 'Open the Ethereum app on the Ledger and try again.',
        0x6d02: 'Open the Ethereum app on the Ledger and try again.',
        0x6e00: 'Open the Ethereum app on the Ledger and try again.',
        0x6e01: 'Open the Ethereum app on the Ledger and try again.',
    };

    const isSupported = () => !!navigator.hid;

    // "m/44'/60'/0'/0/0" → count byte, then each index as 4 bytes
    function pathBytes(path) {
        const parts = String(path).trim().replace(/^m\//i, '').split('/');
        if (parts.length > 10 || !parts.every(p => /^\d{1,10}['hH]?$/.test(p) && parseInt(p, 10) < 0x80000000)) {
            throw new Error("Enter a derivation path such as m/44'/60'/0'/0/0.");
        }
        const out = new Uint8Array(1 + parts.length * 4);
        const view = new DataView(out.buffer);
        out[0] = parts.length;
        parts.forEach((p, i) => view.setUint32(1 + i * 4, parseInt(p, 10) + (/\d$/.test(p) ? 0 : 0x80000000)));
        return out;
    }

    function packets(channel, apdu) {
        const payload = new Uint8Array(2 + apdu.length);
        new DataView(payload.buffer).setUint16(0, apdu.length);
        payload.set(apdu, 2);
        const out = [];
        for (let pos = 0, seq = 0; pos < payload.length; pos += PACKET - 5, seq++) {
            const packet = new Uint8Array(PACKET);
            const view = new DataView(packet.buffer);
            view.setUint16(0, channel);
            packet[2] = TAG_APDU;
            view.setUint16(3, seq);
            packet.set(payload.subarray(pos, pos + PACKET - 5), 5);
            out.push(packet);
        }
        return out;
    }

    // The path and the transaction, in blocks of at most 255 bytes. The app
    // takes a legacy transaction for a finished pre-EIP-155 one when a block
    // ends right before the trailing chain ID, so no block may end there.
    function signBlocks(path, unsignedHex) {
        const tx = ethers.getBytes(unsignedHex);
        const payload = ethers.getBytes(ethers.concat([pathBytes(path), tx]));
        let size = MAX_DATA;
        if (tx[0] >= 0xc0) {
            const tail = ethers.dataLength(ethers.encodeRlp(ethers.decodeRlp(tx).slice(-3))) - 1;
            while (payload.length > size && payload.length % size !== 0 && payload.length % size <= tail) size--;
        }
        const blocks = [];
        for (let pos = 0; pos < payload.length; pos += size) blocks.push(payload.slice(pos, pos + size));
        return blocks;
    }

    class Ledger {
        constructor(device) {
            this.device = device;
            this.channel = crypto.getRandomValues(new Uint16Array(1))[0];
            this.pending = null;
            this.closed = false;
            this.onclose = null;
            this.onReport = e => this.receive(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength));
            this.onDisconnect = e => { if (e.device === device) this.close(); };
            device.addEventListener('inputreport', this.onReport);
            navigator.hid.addEventListener('disconnect', this.onDisconnect);
        }

        close() {
            if (this.closed) return;
            this.closed = true;
            this.device.removeEventListener('inputreport', this.onReport);
            navigator.hid.removeEventListener('disconnect', this.onDisconnect);
            if (this.pending) this.pending.reject(new Error('The Ledger was disconnected.'));
            this.pending = null;
            Promise.resolve(this.device.close()).catch(() => { /* already gone */ });
            if (this.onclose) this.onclose();
        }

        receive(packet) {
            const p = this.pending;
            if (!p) return;
            const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
            // Replies meant for another program or tab carry another channel.
            if (view.getUint16(0) !== this.channel || packet[2] !== TAG_APDU) return;
            if (view.getUint16(3) !== p.seq) {
                this.pending = null;
                p.reject(new Error('The reply from the Ledger was garbled. Reconnect it and try again.'));
                return;
            }
            let body = packet.subarray(5);
            if (p.seq === 0) {
                p.length = view.getUint16(5);
                body = packet.subarray(7);
            }
            p.seq++;
            p.bytes.push(...body.subarray(0, p.length - p.bytes.length));
            if (p.bytes.length === p.length) {
                this.pending = null;
                p.resolve(new Uint8Array(p.bytes));
            }
        }

        async send(ins, p1, p2, data) {
            if (this.closed) throw new Error('The Ledger was disconnected.');
            if (this.pending) throw new Error('The Ledger is still waiting for an answer to the last request. Answer it on the device first.');
            const reply = new Promise((resolve, reject) => {
                this.pending = { resolve, reject, seq: 0, length: 0, bytes: [] };
            });
            reply.catch(() => { /* handled below; a failed write returns earlier */ });
            const apdu = new Uint8Array(5 + data.length);
            apdu.set([0xe0, ins, p1, p2, data.length]);
            apdu.set(data, 5);
            try {
                for (const packet of packets(this.channel, apdu)) await this.device.sendReport(0, packet);
            } catch (e) {
                this.pending = null;
                throw new Error('Could not talk to the Ledger. Reconnect it and try again.');
            }
            const bytes = await reply;
            const status = bytes.length < 2 ? 0 : (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
            if (status !== 0x9000) {
                const error = new Error(STATUS[status] || 'The Ledger returned error 0x' + status.toString(16).padStart(4, '0') + '.');
                error.status = status;
                throw error;
            }
            return bytes.slice(0, -2);
        }

        async getConfig() {
            const r = await this.send(0x06, 0, 0, new Uint8Array(0));
            return { blindSigning: !!(r[0] & 1), version: [r[1], r[2], r[3]] };
        }

        async getAddress(path) {
            const r = await this.send(0x02, 0, 0, pathBytes(path));
            return ethers.computeAddress(ethers.hexlify(r.slice(1, 1 + r[0])));
        }

        // Waits for the person to approve on the device. v is left out: its
        // meaning varies with the type and chain ID, and the parity follows
        // from which one recovers the signer.
        async signTransaction(path, unsignedHex) {
            let r;
            for (const [i, block] of signBlocks(path, unsignedHex).entries()) {
                r = await this.send(0x04, i === 0 ? 0x00 : 0x80, 0x00, block);
            }
            if (r.length !== 65) throw new Error('The reply from the Ledger was garbled. Reconnect it and try again.');
            return { r: ethers.hexlify(r.slice(1, 33)), s: ethers.hexlify(r.slice(33, 65)) };
        }
    }

    // Must run from a click: the browser asks which device to use.
    async function connect() {
        if (!isSupported()) throw new Error('This browser cannot talk to a Ledger. Use Chrome, Edge or another Chromium browser on a computer.');
        const ours = list => list.filter(d => d.vendorId === VENDOR_ID).sort((a, b) => {
            const apdu = d => (d.collections || []).some(c => c.usagePage === USAGE_PAGE);
            return apdu(b) - apdu(a);
        })[0];
        const device = ours(await navigator.hid.getDevices())
            || ours(await navigator.hid.requestDevice({ filters: [{ vendorId: VENDOR_ID }] }));
        if (!device) throw new Error('No Ledger was selected.');
        try { if (!device.opened) await device.open(); }
        catch (e) { throw new Error('Could not open the Ledger. Close Ledger Wallet and other tabs that use it, then try again.'); }
        return new Ledger(device);
    }

    return { isSupported, connect, pathBytes, signBlocks };
})();
