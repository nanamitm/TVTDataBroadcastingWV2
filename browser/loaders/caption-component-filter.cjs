// Pass only the default caption (0x30/0x87) and superimpose (0x38/0x88)
// components to the caption player. A service may send the same caption in
// other components with a different plane (e.g. 0x31 with SWF 9 720x480), and
// all of them share stream_id 0xBD/0xBF, so mixing them makes libaribcaption
// redraw each statement at another size. TVCaption3 selects the same tags.
// Fail the build if an upstream web-bml update changes the anchor.
module.exports = function patchDecodeTS(input) {
    let source = input.toString().replace(/\r\n/g, '\n');
    const before = `            if (parsePES && stream.streamType === 0x06) {
                privatePes.add(stream.elementaryPID);
            }`;
    const after = `            if (parsePES && stream.streamType === 0x06) {
                const componentTag = stream.esInfo.find((esInfo) => esInfo.tag == "streamIdentifier")?.componentTag;
                if (componentTag == null || componentTag === 0x30 || componentTag === 0x38 ||
                    componentTag === 0x87 || componentTag === 0x88) {
                    privatePes.add(stream.elementaryPID);
                }
            }`;
    if (source.split(before).length !== 2) throw new Error('web-bml caption component patch no longer matches; review upstream decode_ts');
    return source.replace(before, after);
};
