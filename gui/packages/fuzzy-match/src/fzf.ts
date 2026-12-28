/**
 * @license
 * The matcher below is ported from fzf for JavaScript 0.5.2
 * (https://github.com/ajitid/fzf-for-js), a port of the algorithm of fzf
 * (https://github.com/junegunn/fzf) by Junegunn Choi.
 *
 * BSD 3-Clause License
 *
 * Copyright (c) 2021, Ajit
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 *
 * 3. Neither the name of the copyright holder nor the names of its
 *    contributors may be used to endorse or promote products derived from
 *    this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

// fzf's basic search with the options fuzzy-match uses: the whole query is one
// fuzzy term (spaces included), scored by fzf's V2 algorithm (V1 once text
// length times query length outgrows the scratch buffer), scanning forward,
// with Latin letters folded to ASCII. Texts and query are NFC-normalized, and
// positions count UTF-16 code units of the normalized text.

export type Casing = "smart-case" | "case-insensitive";

export interface FzfHit {
  index: number;
  score: number;
  start: number;
  positions: Set<number>;
}

export interface PreparedText {
  readonly normalized: string;
  lower: string | null;
  readonly isAscii: boolean;
  readonly loMask: number;
  readonly hiMask: number;
  readonly upperMask: number;
}

export interface PreparedQuery {
  readonly pattern: Uint16Array;
  readonly patternChars: string[];
  readonly patternCaseMask: Uint8Array;
  readonly caseSensitive: boolean;
  readonly isAscii: boolean;
  readonly loMask: number;
  readonly hiMask: number;
  readonly upperMask: number;
}

export interface MatchOutput {
  score: number;
  start: number;
  positions: number[] | null;
}

const SCORE_MATCH = 16;
const SCORE_GAP_START = -3;
const SCORE_GAP_EXTENSION = -1;
const BONUS_BOUNDARY = SCORE_MATCH / 2;
const BONUS_NON_WORD = SCORE_MATCH / 2;
const BONUS_CAMEL_123 = BONUS_BOUNDARY + SCORE_GAP_EXTENSION;
const BONUS_CONSECUTIVE = -(SCORE_GAP_START + SCORE_GAP_EXTENSION);
const BONUS_FIRST_CHAR_MULTIPLIER = 2;

const NON_WORD = 0;
const LOWER = 1;
const UPPER = 2;
const LETTER = 3;
const NUMBER = 4;
const NUMBER_CHAR = /\p{Number}/u;
const LETTER_CHAR = /\p{Letter}/u;
const BMP_SIZE = 65_536;
const V2_LIMIT = 100 * 1024;

// Precomputed ASCII character class lookup table (0..127) and 1-char strings.
const ASCII_CLASS = new Uint8Array(128);
const ASCII_CHAR = new Array<string>(128);
for (let r = 0; r < 128; r++) {
  ASCII_CHAR[r] = String.fromCharCode(r);
  if (r >= 97 && r <= 122) ASCII_CLASS[r] = LOWER;
  else if (r >= 65 && r <= 90) ASCII_CLASS[r] = UPPER;
  else if (r >= 48 && r <= 57) ASCII_CLASS[r] = NUMBER;
  else ASCII_CLASS[r] = NON_WORD;
}

// Precomputed transition bonus lookup table indexed by (prevClass << 3) | charClass.
const BONUS_TABLE = new Int8Array(64);
for (let prevClass = 0; prevClass <= 4; prevClass++) {
  for (let charClass = 0; charClass <= 4; charClass++) {
    let bonus = 0;
    if (prevClass === NON_WORD && charClass !== NON_WORD) {
      bonus = BONUS_BOUNDARY;
    } else if (
      (prevClass === LOWER && charClass === UPPER) ||
      (prevClass !== NUMBER && charClass === NUMBER)
    ) {
      bonus = BONUS_CAMEL_123;
    } else if (charClass === NON_WORD) {
      bonus = BONUS_NON_WORD;
    }
    BONUS_TABLE[(prevClass << 3) | charClass] = bonus;
  }
}

// Letters fzf folds to ASCII: its table (code point, then letter), then every
// letter one combining mark (U+0300 to U+036F) composes, then a Vietnamese
// range per vowel. Later entries win, as in fzf.
const FOLD_TABLE = `216O 223s 248o 273d 295h 305i 320l 322l 359t 383s 384b 385B 387b 390O 392c
393D 394D 396d 398E 400E 402f 403G 407I 409k 410l 412M 413N 414n 415O 421p
427t 429t 430T 434V 436y 438z 477e 485g 544N 545d 549z 564l 565n 566t 567j
570A 571C 572c 573L 574T 575s 576z 579B 580U 581V 582E 583e 584J 585j 586Q
587q 588R 589r 590Y 591y 592a 593a 595b 596o 597c 598d 599d 600e 603e 604e
605e 606e 607j 608g 609g 610G 613h 614h 616i 618I 619l 620l 621l 623m 624m
625m 626n 627n 628N 629o 633r 634r 635r 636r 637r 638r 639r 640R 641R 642s
647t 648t 649u 651v 652v 653w 654y 655Y 656z 657z 663c 665B 666e 667G 668H
669j 670k 671L 672q 686h 867a 868e 869i 870o 871u 872c 873d 874h 875m 876r
877t 878v 879x 7424A 7427B 7428C 7429D 7431E 7432e 7433i 7434J 7435K 7436L
7437M 7438N 7439O 7440O 7441o 7442o 7443o 7446o 7447o 7448P 7449R 7450R
7451T 7452U 7453u 7454u 7455m 7456V 7457W 7458Z 7522i 7523r 7524u 7525v
7834a 7835s 8305i 8341h 8342k 8343l 8344m 8345n 8346p 8347s 8348t 8580c`;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Lazily initialized BMP lookup tables so ASCII-only workloads avoid startup cost.
let charClassTable: Uint8Array | null = null;
let foldCaseSensitiveTable: Uint16Array | null = null;
let foldCaseInsensitiveTable: Uint16Array | null = null;
let v1LowerTable: Uint16Array | null = null;
let v1FoldLowerTable: Uint16Array | null = null;

function buildFolds(): Uint16Array {
  const folds = new Uint16Array(8581);
  for (let i = 0; i < folds.length; i++) folds[i] = i;
  for (const [, code, letter] of FOLD_TABLE.matchAll(/(\d+)([A-Za-z])/g)) {
    folds[Number(code)] = letter!.charCodeAt(0);
  }
  for (let mark = 0x300; mark <= 0x36f; mark++) {
    for (const letter of LETTERS) {
      const composed = (letter + String.fromCodePoint(mark))
        .normalize()
        .codePointAt(0)!;
      if (composed > 126 && composed < folds.length) {
        folds[composed] = letter.charCodeAt(0);
      }
    }
  }
  for (const [vowel, first, last] of [
    ["a", 7844, 7863],
    ["e", 7870, 7879],
    ["o", 7888, 7907],
    ["u", 7912, 7921],
  ] as const) {
    for (let code = first; code <= last; code++) {
      const letter = code % 2 === 0 ? vowel.toUpperCase() : vowel;
      folds[code] = letter.charCodeAt(0);
    }
  }
  return folds;
}

function ensureUnicodeTables() {
  if (
    charClassTable !== null &&
    foldCaseSensitiveTable !== null &&
    foldCaseInsensitiveTable !== null &&
    v1LowerTable !== null &&
    v1FoldLowerTable !== null
  ) {
    return {
      charClass: charClassTable,
      foldCs: foldCaseSensitiveTable,
      foldCi: foldCaseInsensitiveTable,
      v1Lower: v1LowerTable,
      v1FoldLower: v1FoldLowerTable,
    };
  }
  const folds = buildFolds();
  const charClass = new Uint8Array(BMP_SIZE);
  const foldCs = new Uint16Array(BMP_SIZE);
  const foldCi = new Uint16Array(BMP_SIZE);
  const v1Lower = new Uint16Array(BMP_SIZE);
  const v1FoldLower = new Uint16Array(BMP_SIZE);
  for (let r = 0; r < 128; r++) {
    const cls = ASCII_CLASS[r]!;
    charClass[r] = cls;
    foldCs[r] = r;
    const lowered = cls === UPPER ? r + 32 : r;
    foldCi[r] = lowered;
    v1Lower[r] = lowered;
    v1FoldLower[r] = lowered;
  }
  for (let r = 128; r < BMP_SIZE; r++) {
    const char = String.fromCodePoint(r);
    const upperStr = char.toUpperCase();
    const lowerStr = char.toLowerCase();
    let cls: number;
    if (char !== upperStr) cls = LOWER;
    else if (char !== lowerStr) cls = UPPER;
    else if (NUMBER_CHAR.test(char)) cls = NUMBER;
    else if (LETTER_CHAR.test(char)) cls = LETTER;
    else cls = NON_WORD;
    const lo = lowerStr.codePointAt(0)!;
    charClass[r] = cls;
    foldCs[r] = r <= 8580 ? folds[r]! : r;
    const ciBase = cls === UPPER ? lo : r;
    foldCi[r] = ciBase <= 8580 ? folds[ciBase]! : ciBase;
    v1Lower[r] = lo;
    v1FoldLower[r] = lo <= 8580 ? folds[lo]! : lo;
  }
  charClassTable = charClass;
  foldCaseSensitiveTable = foldCs;
  foldCaseInsensitiveTable = foldCi;
  v1LowerTable = v1Lower;
  v1FoldLowerTable = v1FoldLower;
  return { charClass, foldCs, foldCi, v1Lower, v1FoldLower };
}

/** True when every UTF-16 code unit in `text` is strictly ASCII (< 128). */
export function isAsciiString(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return false;
  }
  return true;
}

/** Lowercases a string without allocating when it already contains no uppercase ASCII. */
export function lowerStringFast(text: string, ascii: boolean): string {
  if (!ascii) return text.toLowerCase();
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 65 && code <= 90) return text.toLowerCase();
  }
  return text;
}

// Maps any folded BMP code unit into a deterministic bit index 0..63, folding
// ASCII upper and lower letters onto the same 0..25 bits so case-sensitive and
// case-insensitive queries share one compact candidate presence mask.
function bitIndex(rune: number): number {
  if (rune >= 97 && rune <= 122) return rune - 97;
  if (rune >= 65 && rune <= 90) return rune - 65;
  if (rune >= 48 && rune <= 57) return 26 + (rune - 48);
  if (rune === 47) return 36;
  if (rune === 46) return 37;
  if (rune === 45) return 38;
  if (rune === 95) return 39;
  return 40 + ((Math.imul(rune, 2654435761) >>> 0) % 24);
}

// Precomputed ASCII presence-bit masks indexed by char code 0..127.
const ASCII_LO_BIT = new Int32Array(128);
const ASCII_HI_BIT = new Int32Array(128);
const ASCII_UP_BIT = new Int32Array(128);
for (let r = 0; r < 128; r++) {
  if (r >= 65 && r <= 90) ASCII_UP_BIT[r] = 1 << (r - 65);
  const bit = bitIndex(r);
  if (bit < 32) ASCII_LO_BIT[r] = 1 << bit;
  else ASCII_HI_BIT[r] = 1 << (bit - 32);
}

/** Returns the cached lowercase form of a prepared text, computing it lazily. */
export function getPreparedLower(candidate: PreparedText): string {
  if (candidate.lower === null) {
    candidate.lower = candidate.normalized.toLowerCase();
  }
  return candidate.lower;
}

function prepareUnicodeText(text: string): PreparedText {
  const normalized = text.normalize();
  const len = normalized.length;
  let loMask = 0;
  let hiMask = 0;
  let upperMask = 0;
  const { foldCs, foldCi, v1FoldLower } = ensureUnicodeTables();
  let allAsciiAfterNorm = true;
  for (let i = 0; i < len; i++) {
    const r = normalized.charCodeAt(i);
    if (r >= 128) allAsciiAfterNorm = false;
    const cs = foldCs[r]!;
    if (cs >= 65 && cs <= 90) upperMask |= 1 << (cs - 65);
    const b1 = bitIndex(cs);
    if (b1 < 32) loMask |= 1 << b1;
    else hiMask |= 1 << (b1 - 32);
    const ci = foldCi[r]!;
    if (ci !== cs) {
      const b2 = bitIndex(ci);
      if (b2 < 32) loMask |= 1 << b2;
      else hiMask |= 1 << (b2 - 32);
    }
    const v1f = v1FoldLower[r]!;
    if (v1f !== cs && v1f !== ci) {
      const b3 = bitIndex(v1f);
      if (b3 < 32) loMask |= 1 << b3;
      else hiMask |= 1 << (b3 - 32);
    }
  }
  return {
    normalized,
    lower: normalized.toLowerCase(),
    isAscii: allAsciiAfterNorm,
    loMask,
    hiMask,
    upperMask,
  };
}

/** Prepares text once (NFC, ASCII flag, lazy ASCII lowercase, and 64-bit mask). */
export function prepareText(text: string): PreparedText {
  const len = text.length;
  let loMask = 0;
  let hiMask = 0;
  let upperMask = 0;
  for (let i = 0; i < len; i++) {
    const r = text.charCodeAt(i);
    if (r >= 128) return prepareUnicodeText(text);
    loMask |= ASCII_LO_BIT[r]!;
    hiMask |= ASCII_HI_BIT[r]!;
    upperMask |= ASCII_UP_BIT[r]!;
  }
  return {
    normalized: text,
    lower: upperMask === 0 ? text : null,
    isAscii: true,
    loMask,
    hiMask,
    upperMask,
  };
}

/** Prepares a non-empty query once with folding, casing, and bitmask filters. */
export function prepareQuery(query: string, casing: Casing): PreparedQuery {
  const ascii = isAsciiString(query);
  let normalized = ascii ? query : query.normalize();
  let caseSensitive = false;
  let pattern: Uint16Array;
  let patternChars: string[];
  let patternCaseMask: Uint8Array;
  let loMask = 0;
  let hiMask = 0;
  let upperMask = 0;
  if (ascii) {
    const len = normalized.length;
    pattern = new Uint16Array(len);
    patternChars = new Array<string>(len);
    patternCaseMask = new Uint8Array(len);
    if (casing === "smart-case") {
      for (let i = 0; i < len; i++) {
        const r = normalized.charCodeAt(i);
        if (r >= 65 && r <= 90) {
          caseSensitive = true;
          break;
        }
      }
    }
    const foldLower = casing === "case-insensitive";
    for (let i = 0; i < len; i++) {
      let r = normalized.charCodeAt(i);
      if (foldLower && r >= 65 && r <= 90) r += 32;
      pattern[i] = r;
      patternChars[i] = ASCII_CHAR[r]!;
      patternCaseMask[i] = !caseSensitive && r >= 97 && r <= 122 ? 32 : 0;
      if (caseSensitive && r >= 65 && r <= 90) upperMask |= 1 << (r - 65);
      const bit = bitIndex(r);
      if (bit < 32) loMask |= 1 << bit;
      else hiMask |= 1 << (bit - 32);
    }
    return {
      pattern,
      patternChars,
      patternCaseMask,
      caseSensitive,
      isAscii: true,
      loMask,
      hiMask,
      upperMask,
    };
  }
  caseSensitive =
    casing === "smart-case" && normalized.toLowerCase() !== normalized;
  if (casing === "case-insensitive") normalized = normalized.toLowerCase();
  const { foldCs } = ensureUnicodeTables();
  const len = normalized.length;
  pattern = new Uint16Array(len);
  patternChars = new Array<string>(len);
  patternCaseMask = new Uint8Array(len);
  let patternAscii = true;
  for (let i = 0; i < len; i++) {
    const r = foldCs[normalized.charCodeAt(i)]!;
    pattern[i] = r;
    patternChars[i] = r < 128 ? ASCII_CHAR[r]! : String.fromCharCode(r);
    patternCaseMask[i] = !caseSensitive && r >= 97 && r <= 122 ? 32 : 0;
    if (r >= 128) patternAscii = false;
    if (caseSensitive && r >= 65 && r <= 90) upperMask |= 1 << (r - 65);
    const bit = bitIndex(r);
    if (bit < 32) loMask |= 1 << bit;
    else hiMask |= 1 << (bit - 32);
  }
  return {
    pattern,
    patternChars,
    patternCaseMask,
    caseSensitive,
    isAscii: patternAscii,
    loMask,
    hiMask,
    upperMask,
  };
}

// Finds the earliest index where an ASCII pattern can begin matching inside an
// ASCII string using V8's fast string indexOf; returns -1 if it cannot match.
function asciiFuzzyIndexStr(
  input: string,
  inputLower: string | null,
  inputIsAscii: boolean,
  query: PreparedQuery,
): number {
  if (!inputIsAscii) return 0;
  if (!query.isAscii) return -1;
  const chars = query.patternChars;
  const pattern = query.pattern;
  const len = chars.length;
  let firstIndex = 0;
  let index = 0;
  if (query.caseSensitive) {
    for (let p = 0; p < len; p++) {
      index = input.indexOf(chars[p]!, index);
      if (index < 0) return -1;
      if (p === 0 && index > 0) firstIndex = index - 1;
      index++;
    }
    return firstIndex;
  }
  if (inputLower !== null) {
    for (let p = 0; p < len; p++) {
      index = inputLower.indexOf(chars[p]!, index);
      if (index < 0) return -1;
      if (p === 0 && index > 0) firstIndex = index - 1;
      index++;
    }
    return firstIndex;
  }
  for (let p = 0; p < len; p++) {
    const ch = pattern[p]!;
    let next = input.indexOf(chars[p]!, index);
    if (next !== index && ch >= 97 && ch <= 122) {
      const upperIdx = input.indexOf(ASCII_CHAR[ch - 32]!, index);
      if (upperIdx >= 0 && (next < 0 || upperIdx < next)) next = upperIdx;
    }
    if (next < 0) return -1;
    if (p === 0 && next > 0) firstIndex = next - 1;
    index = next + 1;
  }
  return firstIndex;
}

// Flat scratch buffers reused across candidates with zero subarray allocations.
// Because M <= N and N * M <= V2_LIMIT imply M <= 320, scores stay within
// [0, 7688] and consecutive counts stay within [0, 320], so packing
// (consecutive << 16) | score into one Int32Array avoids carry across bit 16.
// Every read in Phases 1-3 is strictly bounded to cells written for the current
// candidate, so stale values from prior candidates never affect results.
const slabHC = new Int32Array(V2_LIMIT);
const slabBonus = new Int8Array(4096);
const slab32 = new Int32Array(4096);
const PACKED_MATCH_STEP = 0x00010010; // (1 << 16) | SCORE_MATCH

function matchV2String(
  input: string,
  inputLower: string | null,
  inputIsAscii: boolean,
  query: PreparedQuery,
  out: MatchOutput,
  wantPositions: boolean,
  knownFirstIndex = -1,
): boolean {
  const pattern = query.pattern;
  const caseSensitive = query.caseSensitive;
  const M = pattern.length;
  const N = input.length;
  if (M > N) return false;
  if (N * M > V2_LIMIT) {
    return matchV1String(
      input,
      inputLower,
      inputIsAscii,
      query,
      out,
      wantPositions,
      knownFirstIndex,
    );
  }
  const idx =
    knownFirstIndex >= 0
      ? knownFirstIndex
      : asciiFuzzyIndexStr(input, inputLower, inputIsAscii, query);
  if (idx < 0) return false;

  const sHC = N <= slabHC.length ? slabHC : new Int32Array(N);
  const sB = N <= slabBonus.length ? slabBonus : new Int8Array(N);
  const s32 = M + N <= slab32.length ? slab32 : new Int32Array(M + N);
  const tBase = M;

  const tables = inputIsAscii ? null : ensureUnicodeTables();
  const charClassLut = tables?.charClass ?? null;
  const foldLut = tables
    ? caseSensitive
      ? tables.foldCs
      : tables.foldCi
    : null;

  // Phase 1: fold the text, record the first position of each pattern character
  // (in s32[0..M-1]), and score the first character alone (packed in sHC[0..N-1]).
  let maxScore = 0;
  let maxScorePos = 0;
  let pidx = 0;
  let lastIdx = 0;
  const pchar0 = pattern[0]!;
  let pchar = pchar0;
  let prevH0 = 0;
  let prevClass = NON_WORD;
  let inGap = false;
  for (let col = idx; col < N; col++) {
    let char = input.charCodeAt(col);
    let charClass: number;
    if (char <= 127) {
      charClass = ASCII_CLASS[char]!;
      if (!caseSensitive && charClass === UPPER) char += 32;
    } else {
      charClass = charClassLut![char]!;
      char = foldLut![char]!;
    }
    s32[tBase + col] = char;
    const bonus = BONUS_TABLE[(prevClass << 3) | charClass]!;
    sB[col] = bonus;
    prevClass = charClass;
    if (char === pchar) {
      if (pidx < M) {
        s32[pidx] = col;
        pidx++;
        pchar = pattern[pidx < M ? pidx : M - 1]!;
      }
      lastIdx = col;
    }
    if (char === pchar0) {
      const score = SCORE_MATCH + bonus * BONUS_FIRST_CHAR_MULTIPLIER;
      sHC[col] = 0x00010000 | score;
      if (M === 1 && score > maxScore) {
        maxScore = score;
        maxScorePos = col;
        if (bonus === BONUS_BOUNDARY) break;
      }
      prevH0 = score;
      inGap = false;
    } else {
      const gap = inGap ? SCORE_GAP_EXTENSION : SCORE_GAP_START;
      const score = prevH0 + gap;
      prevH0 = score > 0 ? score : 0;
      sHC[col] = prevH0;
      inGap = true;
    }
  }
  if (pidx !== M) return false;
  if (M === 1) {
    out.score = maxScore;
    out.start = maxScorePos;
    out.positions = wantPositions ? [maxScorePos] : null;
    return true;
  }

  // Phase 2: fill packed score/consecutive matrix over f0..lastIdx.
  const f0 = s32[0]!;
  const width = lastIdx - f0 + 1;
  const matSize = width * M;
  let hc = slabHC;
  let hcBase = N;
  if (hcBase + matSize > slabHC.length) {
    hc = new Int32Array(matSize);
    hcBase = 0;
  }
  for (let k = 0; k < width; k++) {
    hc[hcBase + k] = sHC[f0 + k]!;
  }
  for (let row = 1; row < M; row++) {
    const f = s32[row]!;
    const char = pattern[row]!;
    const rowOff = row * width;
    let inGapRow = false;
    let prevScore = 0;
    hc[hcBase + rowOff + f - f0 - 1] = 0;
    for (let col = f; col <= lastIdx; col++) {
      const curIdx = hcBase + rowOff + col - f0;
      let s1 = 0;
      let consecutive = 0;
      const s2: number =
        prevScore + (inGapRow ? SCORE_GAP_EXTENSION : SCORE_GAP_START);
      if (char === s32[tBase + col]) {
        const stepped = hc[curIdx - width - 1]! + PACKED_MATCH_STEP;
        s1 = stepped & 0xffff;
        consecutive = stepped >>> 16;
        const baseBonus = sB[col]!;
        let b = baseBonus;
        if (b === BONUS_BOUNDARY) {
          consecutive = 1;
        } else if (consecutive > 1) {
          const firstBonus = sB[col - consecutive + 1]!;
          if (BONUS_CONSECUTIVE > b) b = BONUS_CONSECUTIVE;
          if (firstBonus > b) b = firstBonus;
        }
        if (s1 + b < s2) {
          s1 += baseBonus;
          consecutive = 0;
        } else {
          s1 += b;
        }
      }
      inGapRow = s1 < s2;
      let score = s1 >= s2 ? s1 : s2;
      if (score < 0) score = 0;
      if (row === M - 1 && score > maxScore) {
        maxScore = score;
        maxScorePos = col;
      }
      prevScore = score;
      hc[curIdx] = (consecutive << 16) | score;
    }
  }

  // Phase 3: backtrace from the best cell. Only read C[row + 1][col + 1] when
  // it falls inside the initialized range F[row + 1]..lastIdx of the next row.
  const positions = wantPositions ? new Array<number>(M) : null;
  let row = M - 1;
  let j = maxScorePos;
  let preferMatch = true;
  for (;;) {
    const rowOff = row * width;
    const nextRow = row + 1;
    const cellIdx = hcBase + rowOff + j - f0;
    const cell = hc[cellIdx]!;
    const s = cell & 0xffff;
    const fRow = s32[row]!;
    const s1 = row > 0 && j >= fRow ? hc[cellIdx - width - 1]! & 0xffff : 0;
    const s2 = j > fRow ? hc[cellIdx - 1]! & 0xffff : 0;
    if (s > s1 && (s > s2 || (s === s2 && preferMatch))) {
      if (positions !== null) positions[row] = j;
      if (row === 0) break;
      row--;
    }
    preferMatch =
      cell >>> 16 > 1 ||
      (nextRow < M &&
        j + 1 >= s32[nextRow]! &&
        j + 1 <= lastIdx &&
        hc[cellIdx + width + 1]! >>> 16 > 0);
    j--;
  }
  out.score = maxScore;
  out.start = j;
  out.positions = positions;
  return true;
}

// fzf's V1: the shortest span that ends at the first full match, scored by
// calculateScore. Its backward pass does not fold letters, as in fzf.
function matchV1String(
  text: string,
  textLower: string | null,
  inputIsAscii: boolean,
  query: PreparedQuery,
  out: MatchOutput,
  wantPositions: boolean,
  knownFirstIndex = -1,
): boolean {
  const pattern = query.pattern;
  const caseSensitive = query.caseSensitive;
  if (
    knownFirstIndex < 0 &&
    asciiFuzzyIndexStr(text, textLower, inputIsAscii, query) < 0
  ) {
    return false;
  }
  const tables = inputIsAscii ? null : ensureUnicodeTables();
  const foldCs = tables?.foldCs ?? null;
  const v1Lower = tables?.v1Lower ?? null;
  let pidx = 0;
  let start = -1;
  let end = -1;
  for (let index = 0; index < text.length; index++) {
    const raw = text.charCodeAt(index);
    const cased = caseSensitive
      ? raw
      : raw <= 127
        ? raw >= 65 && raw <= 90
          ? raw + 32
          : raw
        : v1Lower![raw]!;
    const folded = cased <= 127 ? cased : foldCs![cased]!;
    if (folded !== pattern[pidx]) continue;
    if (start < 0) start = index;
    if (++pidx === pattern.length) {
      end = index + 1;
      break;
    }
  }
  if (start < 0 || end < 0) return false;
  pidx--;
  for (let index = end - 1; index >= start; index--) {
    const raw = text.charCodeAt(index);
    const cased = caseSensitive
      ? raw
      : raw <= 127
        ? raw >= 65 && raw <= 90
          ? raw + 32
          : raw
        : v1Lower![raw]!;
    if (cased === pattern[pidx] && --pidx < 0) {
      start = index;
      break;
    }
  }
  calculateScore(text, inputIsAscii, query, start, end, out, wantPositions);
  return true;
}

function calculateScore(
  text: string,
  inputIsAscii: boolean,
  query: PreparedQuery,
  start: number,
  end: number,
  out: MatchOutput,
  wantPositions: boolean,
): void {
  const pattern = query.pattern;
  const caseSensitive = query.caseSensitive;
  const tables = inputIsAscii ? null : ensureUnicodeTables();
  const charClassLut = tables?.charClass ?? null;
  const foldCs = tables?.foldCs ?? null;
  const v1Lower = tables?.v1Lower ?? null;
  let pidx = 0;
  let score = 0;
  let inGap = false;
  let consecutive = 0;
  let firstBonus = 0;
  const positions: number[] | null = wantPositions ? [] : null;
  const prevRune = start > 0 ? text.charCodeAt(start - 1) : -1;
  let prevClass =
    prevRune < 0
      ? NON_WORD
      : prevRune <= 127
        ? ASCII_CLASS[prevRune]!
        : charClassLut![prevRune]!;
  for (let index = start; index < end; index++) {
    const rune = text.charCodeAt(index);
    const charClass = rune <= 127 ? ASCII_CLASS[rune]! : charClassLut![rune]!;
    const cased = caseSensitive
      ? rune
      : rune <= 127
        ? rune >= 65 && rune <= 90
          ? rune + 32
          : rune
        : v1Lower![rune]!;
    const folded = cased <= 127 ? cased : foldCs![cased]!;
    if (folded === pattern[pidx]) {
      if (positions !== null) positions.push(index);
      score += SCORE_MATCH;
      let bonus = BONUS_TABLE[(prevClass << 3) | charClass]!;
      if (consecutive === 0) {
        firstBonus = bonus;
      } else {
        if (bonus === BONUS_BOUNDARY) firstBonus = bonus;
        if (firstBonus > bonus) bonus = firstBonus;
        if (BONUS_CONSECUTIVE > bonus) bonus = BONUS_CONSECUTIVE;
      }
      score += pidx === 0 ? bonus * BONUS_FIRST_CHAR_MULTIPLIER : bonus;
      inGap = false;
      consecutive++;
      pidx++;
    } else {
      score += inGap ? SCORE_GAP_EXTENSION : SCORE_GAP_START;
      inGap = true;
      consecutive = 0;
      firstBonus = 0;
    }
    prevClass = charClass;
  }
  out.score = score;
  out.start = start;
  out.positions = positions;
}

/**
 * Matches a prepared query against a prepared candidate without allocating
 * per-candidate buffers unless `wantPositions` is true or the input exceeds the
 * shared scratch slab.
 */
export function matchPreparedInto(
  candidate: PreparedText,
  query: PreparedQuery,
  out: MatchOutput,
  wantPositions: boolean,
): boolean {
  if (query.pattern.length > candidate.normalized.length) return false;
  if (
    (query.loMask & ~candidate.loMask) !== 0 ||
    (query.hiMask & ~candidate.hiMask) !== 0
  ) {
    return false;
  }
  if (query.caseSensitive && (query.upperMask & ~candidate.upperMask) !== 0) {
    return false;
  }
  const lower =
    !query.caseSensitive && candidate.isAscii
      ? getPreparedLower(candidate)
      : candidate.lower;
  return matchV2String(
    candidate.normalized,
    lower,
    candidate.isAscii,
    query,
    out,
    wantPositions,
  );
}

/**
 * Branchless single-pass ASCII check + subsequence pre-scan for ASCII queries.
 * Returns `>= 0` (`firstIndex`) when a pure-ASCII text matches, `-1` when a
 * pure-ASCII text cannot match, and `-2` when non-ASCII fallback is needed.
 */
export function scanRawSubseq(text: string, query: PreparedQuery): number {
  const pattern = query.pattern;
  const M = pattern.length;
  const N = text.length;
  if (!query.isAscii || M === 0) return -2;
  if (M > N) return isAsciiString(text) ? -1 : -2;
  const masks = query.patternCaseMask;
  let pidx = 0;
  let target = pattern[0]!;
  let firstIndex = 0;
  if (query.caseSensitive) {
    for (let i = 0; i < N; i++) {
      const raw = text.charCodeAt(i);
      if (raw >= 128) return -2;
      if (raw === target) {
        if (pidx === 0) firstIndex = i > 0 ? i - 1 : 0;
        if (++pidx === M) {
          for (let k = i + 1; k < N; k++) {
            if (text.charCodeAt(k) >= 128) return -2;
          }
          return firstIndex;
        }
        target = pattern[pidx]!;
      }
    }
    return -1;
  }
  let mask = masks[0]!;
  for (let i = 0; i < N; i++) {
    const raw = text.charCodeAt(i);
    if (raw >= 128) return -2;
    if ((raw | mask) === target) {
      if (pidx === 0) firstIndex = i > 0 ? i - 1 : 0;
      if (++pidx === M) {
        for (let k = i + 1; k < N; k++) {
          if (text.charCodeAt(k) >= 128) return -2;
        }
        return firstIndex;
      }
      target = pattern[pidx]!;
      mask = masks[pidx]!;
    }
  }
  return -1;
}

/** Matches a raw pure-ASCII string whose earliest candidate index is known. */
export function matchKnownAsciiInto(
  text: string,
  query: PreparedQuery,
  firstIndex: number,
  out: MatchOutput,
  wantPositions: boolean,
): boolean {
  return matchV2String(text, null, true, query, out, wantPositions, firstIndex);
}

/**
 * Matches a raw string against a prepared query without allocating a
 * `PreparedText`. Returns `1` on match, `0` when a pure-ASCII input fails to
 * match an ASCII query, and `2` when a non-ASCII input fails to match.
 */
export function matchRawStatus(
  text: string,
  query: PreparedQuery,
  out: MatchOutput,
  wantPositions: boolean,
): 0 | 1 | 2 {
  const scan = scanRawSubseq(text, query);
  if (scan === -1) return 0;
  if (scan >= 0) {
    return matchV2String(text, null, true, query, out, wantPositions, scan)
      ? 1
      : 0;
  }
  const M = query.pattern.length;
  if (M > text.length) return isAsciiString(text) ? 0 : 2;
  const ascii = isAsciiString(text);
  const normalized = ascii ? text : text.normalize();
  if (M > normalized.length) return ascii ? 0 : 2;
  return matchV2String(normalized, null, ascii, query, out, wantPositions)
    ? 1
    : ascii
      ? 0
      : 2;
}

/**
 * One-shot match directly on a raw string without precomputing masks or
 * allocating a PreparedText wrapper (used for uncached single-query scans).
 */
export function matchRawInto(
  text: string,
  query: PreparedQuery,
  out: MatchOutput,
  wantPositions: boolean,
): boolean {
  return matchRawStatus(text, query, out, wantPositions) === 1;
}

/**
 * Prepares texts once; each call returns the texts that match the query, best
 * first. Equal scores go by earlier start, then shorter text, then input
 * order. An empty query returns every text unscored, in input order.
 */
export function createFzf(
  texts: readonly string[],
  casing: Casing,
): (query: string) => FzfHit[] {
  const prepared = texts.map(prepareText);
  const out: MatchOutput = { score: 0, start: 0, positions: null };
  return (query) => {
    if (query.length === 0 || texts.length === 0) {
      return texts.map((_, index) => ({
        index,
        score: 0,
        start: -1,
        positions: new Set<number>(),
      }));
    }
    const pq = prepareQuery(query, casing);
    const hits: FzfHit[] = [];
    for (let index = 0; index < prepared.length; index++) {
      if (!matchPreparedInto(prepared[index]!, pq, out, true)) continue;
      hits.push({
        index,
        score: out.score,
        start: out.start,
        positions: new Set(out.positions!),
      });
    }
    return hits.sort(
      (left, right) =>
        right.score - left.score ||
        left.start - right.start ||
        texts[left.index]!.length - texts[right.index]!.length,
    );
  };
}
