// The receiver stand-in that B62Shim.h injects into 4K data broadcasting apps.
// A media element must never start loading romsound://: WebView2 leaves the
// unregistered scheme pending and the whole frame hangs (NHK BS4K's d button).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('../browser/node_modules/jsdom');

const header = fs.readFileSync(path.join(__dirname, '../TVTDataBroadcastingWV2/B62Shim.h'), 'utf8');
const script = [...header.matchAll(/LR"JS\(([\s\S]*?)\)JS"/g)].map(m => m[1]).join('');
assert.ok(script.includes('romsound'), 'shim script extracted');

const dom = new JSDOM('<!DOCTYPE html><body><audio id="static" src="romsound://1"></audio></body>', {
    url: 'https://tvtdatabroadcastingwv2-b62.invalid/sh4/40/001/startup/html/index.html',
    runScripts: 'outside-only',
});
const { window } = dom;
const posted = [];
window.top.postMessage = message => posted.push(message);
// jsdom does not implement media playback or constructable style sheets.
window.HTMLMediaElement.prototype.play = function () { return Promise.resolve('native'); };
window.CSSStyleSheet.prototype.replaceSync = function () {};
if (!window.document.adoptedStyleSheets) window.document.adoptedStyleSheets = [];
window.eval(script);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const romSound = element => element.getAttribute('data-b62-romsound');

(async () => {
    const { document } = window;
    // Present before the shim's observer (the page's own markup on a receiver is
    // parsed after the shim, which the observer covers; here it predates it).
    window.eval('document.getElementById("static").setAttribute("src", "romsound://1")');
    assert.equal(document.getElementById('static').hasAttribute('src'), false, 'setAttribute("src") keeps romsound out of src');
    assert.equal(romSound(document.getElementById('static')), 'romsound://1');

    // nhksh.playRomSound: $('<audio id="romsound7" src="romsound://7"></audio>').appendTo("body").play()
    const holder = document.createElement('div');
    holder.innerHTML = '<audio id="romsound7" src="romsound://7"></audio>';
    const audio = holder.firstChild;
    document.body.appendChild(audio);
    await flush();
    assert.equal(audio.hasAttribute('src'), false, 'markup-added audio loses its romsound src');
    assert.equal(romSound(audio), 'romsound://7', 'the sound is remembered');
    await audio.play();
    // The message object comes from the window's realm; compare it as JSON.
    assert.equal(JSON.stringify(posted.at(-1)), JSON.stringify({ source: 'b62Application', type: 'romsound', id: 7 }), 'play() asks the page for the sound');

    const nested = document.createElement('div');
    nested.innerHTML = '<video><source src="ROMSOUND://3"></video>';
    document.body.appendChild(nested);
    await flush();
    const source = nested.querySelector('source');
    assert.equal(source.hasAttribute('src'), false, 'a <source> child loses its romsound src');
    await nested.querySelector('video').play();
    assert.equal(posted.at(-1).id, 3, 'play() finds the sound on a <source> child');

    const assigned = document.createElement('audio');
    assigned.src = 'romsound://5';
    assert.equal(assigned.hasAttribute('src'), false, 'the src property keeps romsound out of src');
    assert.equal(assigned.src, 'romsound://5', 'the src property still reads the sound');
    const constructed = new window.Audio('romsound://6');
    assert.equal(constructed.hasAttribute('src'), false, 'new Audio(romsound) does not load');
    assert.ok(constructed instanceof window.HTMLAudioElement, 'new Audio() still makes an audio element');
    await constructed.play();
    assert.equal(posted.at(-1).id, 6);

    // Ordinary media and attributes are untouched.
    const normal = new window.Audio('sound.mp3');
    assert.equal(normal.getAttribute('src'), 'sound.mp3', 'other audio keeps its src');
    assert.equal(await normal.play(), 'native', 'other audio plays natively');
    const image = document.createElement('img');
    image.setAttribute('src', 'romsound://9');
    assert.equal(image.getAttribute('src'), 'romsound://9', 'only media elements are rewritten');
    const later = document.createElement('audio');
    document.body.appendChild(later);
    later.setAttribute('data-x', '1');
    window.Element.prototype.setAttribute.call(later, 'SRC', 'romsound://4');
    assert.equal(later.hasAttribute('src'), false, 'attribute names are case-insensitive');

    console.log('B62 shim romsound tests passed: 16 checks');
    // The shim's timers would keep the process alive.
    window.close();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
