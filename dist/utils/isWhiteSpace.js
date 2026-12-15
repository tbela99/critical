/* 
	Generate critical CSS path from HTML pages to enable instantaneous rendering

	Author(s): Thierry Bela
	Version: 1.3.2
	License: MIT OR LGPL-3.0
 */
/**
 *
 * test whitespace codepoints
 * @internal
 * @ignore
 */
function isWhiteSpace(codepoint) {
    return codepoint == 0x9 || codepoint == 0x20 ||
        // isNewLine
        codepoint == 0xa || codepoint == 0xc || codepoint == 0xd;
}

export { isWhiteSpace };
//# sourceMappingURL=isWhiteSpace.js.map
