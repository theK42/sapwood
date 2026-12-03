// SHA-256 (FIPS 180-4) of a string's UTF-8 bytes, as lowercase hex.
// Core is pure and synchronous on every platform; WebCrypto is async and Node's
// crypto isn't available in the browser, so the manifest's hashes are computed here.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of text given in parts, as if joined: for files too large to be one string. */
export class Sha256 {
  private readonly h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  private readonly w = new Uint32Array(64);
  /** Bytes not yet a whole 64-byte block. */
  private readonly rest = new Uint8Array(64);
  private restLen = 0;
  /** UTF-8 bytes given so far. */
  bytes = 0;
  private readonly enc = new TextEncoder();
  /** A part's last character, when it's the first half of a surrogate pair split across parts. */
  private high = "";

  update(text: string): this {
    if (this.high) {
      text = this.high + text;
      this.high = "";
    }
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      this.high = text.slice(-1);
      text = text.slice(0, -1);
    }
    this.add(this.enc.encode(text));
    return this;
  }

  private add(bytes: Uint8Array): void {
    this.bytes += bytes.length;
    let i = 0;
    if (this.restLen) {
      const n = Math.min(64 - this.restLen, bytes.length);
      this.rest.set(bytes.subarray(0, n), this.restLen);
      this.restLen += n;
      i = n;
      if (this.restLen < 64) return;
      this.block(this.rest, 0);
      this.restLen = 0;
    }
    for (; i + 64 <= bytes.length; i += 64) this.block(bytes, i);
    this.rest.set(bytes.subarray(i), 0);
    this.restLen = bytes.length - i;
  }

  /** The hash, as lowercase hex. Give no more parts after. */
  digest(): string {
    if (this.high) {
      this.add(this.enc.encode(this.high)); // a lone surrogate, encoded as TextEncoder does
      this.high = "";
    }
    const bitLen = this.bytes * 8;
    const tail = new Uint8Array(this.restLen + 9 <= 64 ? 64 : 128);
    tail.set(this.rest.subarray(0, this.restLen));
    tail[this.restLen] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.length - 8, Math.floor(bitLen / 2 ** 32));
    view.setUint32(tail.length - 4, bitLen >>> 0);
    for (let off = 0; off < tail.length; off += 64) this.block(tail, off);
    return [...this.h].map((x) => x.toString(16).padStart(8, "0")).join("");
  }

  private block(bytes: Uint8Array, off: number): void {
    const { h, w } = this;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!, b = w[i - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as number[];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const t1 = (hh! + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d! + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a!) >>> 0; h[1] = (h[1]! + b!) >>> 0; h[2] = (h[2]! + c!) >>> 0; h[3] = (h[3]! + d!) >>> 0;
    h[4] = (h[4]! + e!) >>> 0; h[5] = (h[5]! + f!) >>> 0; h[6] = (h[6]! + g!) >>> 0; h[7] = (h[7]! + hh!) >>> 0;
  }
}

export function sha256(text: string): string {
  return new Sha256().update(text).digest();
}
