// The product decoder with the webpack loader must forward only the default
// caption/superimpose components. A service may send the same caption in 0x31
// with another plane; mixing it into stream_id 0xBD redraws each caption.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const patch = require('../browser/loaders/caption-component-filter.cjs');

const file = path.join(__dirname, '../web-bml/dist/server/decode_ts.js');
const decodeModule = new Module(file, module);
decodeModule.filename = file;
decodeModule.paths = Module._nodeModulePaths(path.dirname(file));
decodeModule._compile(patch(fs.readFileSync(file, 'utf8')), file);
const { decodeTS } = decodeModule.exports;

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const b of bytes) {
        crc ^= b << 24;
        for (let i = 0; i < 8; i++) crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) : (crc << 1);
    }
    return crc >>> 0;
}

function section(tableId, idExt, body) {
    const length = 5 + body.length + 4;
    const s = [tableId, 0xb0 | (length >> 8), length & 0xff, idExt >> 8, idExt & 0xff, 0xc1, 0, 0, ...body];
    const crc = crc32(s);
    return [...s, crc >>> 24, (crc >> 16) & 0xff, (crc >> 8) & 0xff, crc & 0xff];
}

const counters = new Map();
function packet(pid, payload, pusi) {
    const cc = counters.get(pid) ?? 0;
    counters.set(pid, (cc + 1) & 15);
    const p = new Uint8Array(188).fill(0xff);
    p.set([0x47, (pusi ? 0x40 : 0) | (pid >> 8), pid & 0xff, 0x10 | cc]);
    p.set(payload.slice(0, 184), 4);
    return p;
}

function pes(streamId, pts, data) {
    const header = [0x80, 0x80, 0x05, 0x21 | ((pts >> 29) & 0x0e), (pts >> 22) & 0xff, 0x01 | ((pts >> 14) & 0xfe), (pts >> 7) & 0xff, 0x01 | ((pts << 1) & 0xfe)];
    const length = header.length + data.length;
    return [0, 0, 1, streamId, length >> 8, length & 0xff, ...header, ...data];
}

const serviceId = 0x0065;
const pmtBody = [0xe1, 0xff, 0xf0, 0x00];
for (const [pid, tag] of [[0x130, 0x30], [0x131, 0x31], [0x138, 0x38], [0x139, 0x39]]) {
    pmtBody.push(0x06, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, 0x03, 0x52, 0x01, tag);
}
const messages = [];
const stream = decodeTS({ sendCallback: (msg) => messages.push(msg), serviceId, parsePES: true });
const packets = [
    packet(0, [0, ...section(0x00, 1, [serviceId >> 8, serviceId & 0xff, 0xe1, 0xf0])], true),
    packet(0x1f0, [0, ...section(0x02, serviceId, pmtBody)], true),
];
for (let i = 0; i < 2; i++) {
    for (const [pid, streamId, marker] of [[0x130, 0xbd, 0x30], [0x131, 0xbd, 0x31], [0x138, 0xbf, 0x38], [0x139, 0xbf, 0x39]]) {
        packets.push(packet(pid, pes(streamId, 90000 * (i + 1), [0x80, 0xff, 0xf0, marker, i]), true));
    }
}
const all = new Uint8Array(188 * packets.length);
packets.forEach((p, i) => all.set(p, 188 * i));
stream.push(all);

const markers = messages.filter((m) => m.type === 'pes').map((m) => m.data.at(-2));
assert.ok(markers.length > 0, 'caption PES must still be forwarded');
assert.ok(markers.includes(0x30), 'default caption component is forwarded');
assert.ok(!markers.includes(0x31), 'alternate caption component is dropped');
assert.ok(!markers.includes(0x39), 'alternate superimpose component is dropped');
console.log('caption component tests passed', markers.map((m) => m.toString(16)).join(','));
