/**
 * 服务端二维码 PNG 生成（Telegram sendPhoto 用）。
 *
 * 用已在依赖里的 qrcode 核心算法（纯 JS，无 fs/canvas）拿到模块矩阵，
 * 再手写最小 PNG 编码（存储型 DEFLATE 块，无压缩库依赖），
 * 避免把订阅链接发给第三方二维码服务。
 */

import QRCodeCore from 'qrcode/lib/core/qrcode.js';

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
    let a = 1;
    let b = 0;
    for (const byte of bytes) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
}

function pngChunk(type, data) {
    const typeBytes = new TextEncoder().encode(type);
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(typeBytes, 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
}

/** zlib 流：存储型（未压缩）DEFLATE 块，单块上限 65535 字节。 */
function zlibStore(data) {
    const blocks = [];
    let offset = 0;
    do {
        const slice = data.subarray(offset, offset + 65535);
        const isFinal = offset + slice.length >= data.length;
        const header = new Uint8Array(5);
        header[0] = isFinal ? 1 : 0;
        header[1] = slice.length & 0xff;
        header[2] = (slice.length >> 8) & 0xff;
        const nlen = ~slice.length & 0xffff;
        header[3] = nlen & 0xff;
        header[4] = (nlen >> 8) & 0xff;
        blocks.push(header, slice);
        offset += slice.length;
    } while (offset < data.length);
    const total = 2 + blocks.reduce((sum, part) => sum + part.length, 0) + 4;
    const out = new Uint8Array(total);
    out[0] = 0x78;
    out[1] = 0x01;
    let pos = 2;
    for (const part of blocks) {
        out.set(part, pos);
        pos += part.length;
    }
    new DataView(out.buffer).setUint32(pos, adler32(data));
    return out;
}

/**
 * 生成二维码 PNG 字节。scale 为每模块像素数，margin 为静区模块数。
 * 链接太长超出二维码容量时抛错，调用方提示改复制链接。
 */
export function buildQrPng(text, { scale = 8, margin = 2 } = {}) {
    const qr = QRCodeCore.create(String(text || ''), { errorCorrectionLevel: 'M' });
    const size = qr.modules.size;
    const data = qr.modules.data;
    const dimension = (size + margin * 2) * scale;
    // 每行：1 字节滤波器 + 灰度像素（0 黑 / 255 白）
    const raw = new Uint8Array(dimension * (dimension + 1));
    for (let y = 0; y < dimension; y++) {
        const rowStart = y * (dimension + 1);
        raw[rowStart] = 0;
        const moduleY = Math.floor(y / scale) - margin;
        for (let x = 0; x < dimension; x++) {
            const moduleX = Math.floor(x / scale) - margin;
            const dark =
                moduleX >= 0 &&
                moduleY >= 0 &&
                moduleX < size &&
                moduleY < size &&
                data[moduleY * size + moduleX];
            raw[rowStart + 1 + x] = dark ? 0 : 255;
        }
    }
    const ihdr = new Uint8Array(13);
    const ihdrView = new DataView(ihdr.buffer);
    ihdrView.setUint32(0, dimension);
    ihdrView.setUint32(4, dimension);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 0; // color type: grayscale
    const parts = [
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlibStore(raw)),
        pngChunk('IEND', new Uint8Array(0)),
    ];
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const png = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) {
        png.set(part, pos);
        pos += part.length;
    }
    return png;
}
