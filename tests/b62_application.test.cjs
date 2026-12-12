const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../browser/node_modules/typescript');
const source = fs.readFileSync(path.join(__dirname, '../browser/src/b62_application.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
const sent = [];
const context = {
    exports: {}, console, Date,
    window: { addEventListener() {}, setTimeout, clearTimeout },
    document: { createElement() { return {
        style: {}, setAttribute() {}, remove() {},
        contentWindow: { postMessage(message) { sent.push(message); } },
    }; } },
};
vm.createContext(context);
vm.runInContext(compiled.outputText, context);
const container = { clientWidth: 960, clientHeight: 540, querySelector() { return null; }, insertBefore() {} };
const app = new context.exports.B62ApplicationFrame(container, () => {}, () => {}, () => {}, () => ({}), () => {});
const origin = 'https://tvtdatabroadcastingwv2-b62.invalid';
const message = {
    emtTag: 1, messageGroupId: 1, timeMode: 2, timeSeconds: 100,
    timeFraction: 0, messageType: 0, messageId: 258, privateData: 'old-app-event',
};
app.update(origin + '/old.html', 1);
app.pushEventMessage(message);
assert.equal(app.nptPending.length, 1, 'event waits for timing references');
app.update(origin + '/new.html', 2);
assert.equal(app.nptPending.length, 0, 'URL change discards old pending events');
app.setBroadcastTime(1000000);
app.setNptReference({ emtTag: 1, utcSeconds: 2208989800, utcFraction: 0, nptSeconds: 100, nptFraction: 0, leapIndicator: 0, scale: 3 });
assert.equal(sent.filter(m => m.type === 'eventMessage').length, 0, 'old event never reaches new frame');
app.pushEventMessage({ ...message, privateData: 'new-app-event' });
assert.equal(sent.filter(m => m.type === 'eventMessage').length, 1, 'new app still receives its event');
assert.equal(sent.find(m => m.type === 'eventMessage').message.private_data_byte, 'new-app-event');
app.setNptReference({ emtTag: 1, utcSeconds: 2208989800, utcFraction: 0, nptSeconds: 100, nptFraction: 0, leapIndicator: 0, scale: 1 });
app.pushEventMessage({ ...message, timeSeconds: 200 });
assert.equal(app.nptPending.length, 1, 'frozen NPT keeps future event pending');
app.update(origin + '/new.html', 3);
assert.equal(app.nptPending.length, 0, 'version change clears pending event');
assert.equal(app.nptReferences.size, 1, 'same-service reference survives app replacement');
app.pushEventMessage({ ...message, timeSeconds: 200 });
app.onFrameMessage({ origin, source: app.frame.contentWindow, data: { source: 'b62Application', type: 'destroy' } });
assert.equal(app.nptPending.length, 0, 'application destroy clears pending event');
assert.equal(app.frame, null, 'application frame destroyed');

const startup = new context.exports.B62ApplicationFrame(container, () => {}, () => {}, () => {}, () => ({}), () => {});
startup.update(origin + '/startup.html', 1);
sent.length = 0;
startup.setBroadcastTime(1000000);
startup.pushEventMessage({ ...message, timeMode: 1, timeSeconds: 2208989801 });
startup.pushCaption({ pts: 45000, delay: 250, dataType: 0, tmd: 15, resolution: 1, data: 'caption' });
assert.equal(sent.some(m => m.type === 'caption'), false, 'a timed caption waits for PCR');
startup.updateTime(2 ** 33 / 90 - 250);
startup.updateTime(749);
assert.equal(sent.some(m => m.type === 'caption' || m.type === 'eventMessage'), false);
startup.updateTime(750);
assert.equal(sent.filter(m => m.type === 'eventMessage').length, 1, 'TOT before PCR advances across wrap');
assert.equal(sent.filter(m => m.type === 'caption').length, 1, 'PTS and delay survive startup');
console.log('B62 startup clock tests passed');

// Overlay rectangles come from the application; disjointRects() is cubic in their count.
const many = Array.from({ length: 5000 }, (_, i) => ({ left: i, top: i, width: 2, height: 2 }));
const overlays = context.exports.sanitizeVideoOverlays([...many, { left: NaN, top: 0, width: 1, height: 1 }]);
assert.equal(overlays.length, context.exports.maxVideoOverlays, 'overlay count is capped');
// Objects created in the vm context have its own prototypes; compare them as JSON.
const json = value => JSON.stringify(value);
assert.equal(json(context.exports.sanitizeVideoOverlays([{ left: 0, top: 0, width: -1, height: 1 }, { left: '1', top: 0, width: 1, height: 1 },
    { left: 1e12, top: 0, width: 1, height: 1 }, { left: 1, top: 2, width: 3, height: 4 }])),
    json([{ left: 1, top: 2, width: 3, height: 4 }]), 'invalid overlay rectangles are dropped');
assert.equal(json(context.exports.sanitizeVideoOverlays('x')), '[]', 'non-array overlays are ignored');
app.update(origin + '/video.html', 1);
app.onFrameMessage({ origin, source: app.frame.contentWindow, data: { source: 'b62Application', type: 'videoRect',
    rect: { left: 'x' }, above: many, viewport: { width: 1e9, height: 1e9 } } });
assert.equal(app.videoRect, null, 'malformed video rectangle is ignored');
assert.equal(app.videoOverlays.length, context.exports.maxVideoOverlays, 'frame message overlays are capped');
assert.equal(json(app.appSize), json({ width: 3840, height: 2160 }), 'oversized viewport is ignored');
// A page that placed the video (the top menu) navigates back to one that does
// not: the new document's hello forgets the old hole.
app.onFrameMessage({ origin, source: app.frame.contentWindow, data: { source: 'b62Application', type: 'videoRect',
    rect: { left: 100, top: 50, width: 640, height: 360 }, above: [] } });
assert.notEqual(app.videoRect, null, 'video rectangle is placed');
const askEvent = () => app.onFrameMessage({ origin, source: app.frame.contentWindow,
    data: { source: 'b62Application', type: 'getEventInformation', id: 1 } });
askEvent();
app.onFrameMessage({ origin, source: app.frame.contentWindow, data: { source: 'b62Application', type: 'hello' } });
assert.equal(app.videoRect, null, 'a new document starts without the previous video rectangle');
assert.equal(app.videoOverlays.length, 0, 'a new document starts without the previous overlays');
app.setFollowingEvent(null);
assert.equal(sent.filter(m => m.id === 1).length, 0, 'old response must not reach a new document in the same frame');
askEvent();
app.setFollowingEvent(null);
assert.equal(sent.filter(m => m.id === 1).length, 1, 'new document can reuse the same request id');
askEvent();
app.update(null);
assert.equal(app.eventInformationTimeout, null, 'closing cancels the pending timer');
assert.equal(app.eventInformationRequests.length, 0, 'closing releases the old window');
// A new document asking while the previous document's lookup is still in flight
// reuses that lookup instead of asking the host again.
let lookups = 0;
const asker = new context.exports.B62ApplicationFrame(container, () => {}, () => {}, () => { lookups++; }, () => ({}), () => {});
asker.update(origin + '/ask.html', 1);
const ask = id => asker.onFrameMessage({ origin, source: asker.frame.contentWindow,
    data: { source: 'b62Application', type: 'getEventInformation', id } });
ask(1);
asker.onFrameMessage({ origin, source: asker.frame.contentWindow, data: { source: 'b62Application', type: 'hello' } });
ask(1);
assert.equal(lookups, 1, 'an in-flight lookup is not repeated');
sent.length = 0;
asker.setFollowingEvent(null);
assert.equal(sent.filter(m => m.id === 1).length, 1, 'the late answer serves the new document once');
ask(2);
assert.equal(lookups, 2, 'a new lookup starts after the answer');
asker.setFollowingEvent(null);
asker.update(null);

// Waiting messages are bounded even if no NPT reference or due time ever arrives.
const limit = context.exports.maxQueuedMessages;
// Leaving the application drops the service's NPT references, so NPT-timed
// messages have to wait for a new one.
app.update(null);
app.update(origin + '/queues.html', 1);
for (let i = 0; i < limit * 3; ++i) app.pushEventMessage({ ...message, messageId: i, privateData: `npt-${i}` });
assert.equal(app.nptPending.length, limit, 'NPT-timed messages waiting for a reference are capped');
assert.equal(app.nptPending.at(-1).privateData, `npt-${limit * 3 - 1}`, 'the newest NPT-timed message is kept');
app.update(origin + '/queues.html', 2);
app.setBroadcastTime(1000000);
for (let i = 0; i < limit * 3; ++i) {
    // time_mode 1 (UTC) one hour ahead stays queued until due
    app.pushEventMessage({ ...message, timeMode: 1, timeSeconds: 2208988800 + 1000 + 3600, messageId: i, privateData: `utc-${i}` });
}
assert.equal(app.eventQueue.length, limit, 'future event messages are capped');
console.log('B62 application lifecycle tests passed: 29 checks');
