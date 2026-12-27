export interface DecodedPng {
  width: number;
  height: number;
  colorType: number;
  chunks: string[];
  data: Buffer;
}

export function decodePng(input: Uint8Array): DecodedPng;
export function encodePng(
  width: number,
  height: number,
  rgba: Uint8Array,
): Buffer;
export function resizeRgba(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Buffer;
export function extendRgba(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  inset: number,
  rgb: readonly [number, number, number],
): Buffer;
