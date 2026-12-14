import { crc32, deflateSync } from "node:zlib";

export function png4k() {
  const int = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const chunk = (name: string, payload: Buffer) => {
    const data = Buffer.concat([Buffer.from(name),payload]);
    return Buffer.concat([int(payload.length),data,int(crc32(data))]);
  };
  const w = 3840, h = 2160;
  const pixels = Buffer.alloc((1+w*3)*h);
  for (let y = 0; y < h; y++) {
    let i = y*(1+w*3)+1;
    for (let x = 0; x < w; x++) {
      pixels[i++] = x >> 2;
      pixels[i++] = y >> 2;
      pixels[i++] = (x+y) >> 2;
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),
    chunk("IHDR",Buffer.concat([int(w),int(h),Buffer.from([8,2,0,0,0])])),
    chunk("IDAT",deflateSync(pixels,{level:1})),chunk("IEND",Buffer.alloc(0))]);
}
