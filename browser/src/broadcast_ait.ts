// Extra validation in front of web-bml's AIT wire decoder: section length,
// CRC_32 and section_number. web-bml reads application_identifier as
// organization_id (32 bits), application_id (16 bits) since fc1aeb1, so the
// IDs are passed through unchanged (ARIB STD-B23 Part 2 Table 10-6).
import { parseAITSection as upstreamParse, SectionAssembler } from "../../web-bml/dist/server/ait.js";
export { SectionAssembler };

export function parseAITSection(bytes: Uint8Array) {
    if (bytes.length < 16 || bytes.length > 4096 || bytes.length !== 3 + (((bytes[1] & 15) << 8) | bytes[2])) return undefined;
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte << 24;
        for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0)) >>> 0;
    }
    if (crc !== 0) return undefined;
    try {
        const section = upstreamParse(bytes);
        if (!section || section.sectionNumber > section.lastSectionNumber) return undefined;
        return section;
    } catch {
        return undefined;
    }
}
