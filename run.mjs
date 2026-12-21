// Fastest Phone Normalizer: one pass over the input bytes.
//
// Reads the single file in /input (<id>.in) and writes one answer per
// line to /output/<id>.out: the number in E.164 form, or INVALID.
// The seven reading steps and the table of 46 calling codes from the
// brief are applied exactly, in order, to every line.
//
// The scan is a single pass over the raw bytes. Digits of the current
// line are collected into a small reused array; noise characters are
// skipped where they stand; a letter or # starts the extension tail,
// which is checked in place and dropped. Answers are written into one
// preallocated output buffer, so a run allocates almost nothing per
// line. A line already known bad is skipped to its LF in a tight
// loop, since nothing later on it can change the answer.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";

// Calling-code table, packed for lookup by the first two digits.
// Each entry packs the code length (bits 0-1), a trunk-0 flag
// (bit 2) and a mask of allowed national-number lengths (bit 3 +
// length). A negative entry means the first two digits open a
// three-digit code: -(group + 1), and THREE holds that group's
// entries by third digit, ten to a group. Zero means no code of
// the table starts this way. TWO[1] is the one-digit code 1.
//
// The rows packed here, code / trunk / lengths: 1 / none / 10;
// 20 / 0 / 8,9,10; 27 / 0 / 9; 30 / none / 10; 31 / 0 / 9;
// 32 / 0 / 8,9; 33 / 0 / 9; 34 / none / 9; 39 / none / 6-11;
// 40 / 0 / 9; 41 / 0 / 9; 44 / 0 / 9,10; 45 / none / 8;
// 46 / 0 / 7,8,9; 47 / none / 8; 48 / none / 9; 49 / 0 / 6-11;
// 51 / 0 / 8,9; 52 / none / 10; 55 / 0 / 10,11; 56 / none / 9;
// 60 / 0 / 8,9,10; 61 / 0 / 9; 64 / 0 / 8,9,10; 65 / none / 8;
// 66 / 0 / 8,9; 81 / 0 / 9,10; 82 / 0 / 8,9,10; 84 / 0 / 9,10;
// 86 / 0 / 10,11; 90 / 0 / 10; 91 / 0 / 10; 92 / 0 / 9,10;
// 94 / 0 / 9; 212 / 0 / 9; 234 / 0 / 8,10; 254 / 0 / 9;
// 351 / none / 9; 353 / 0 / 7,8,9; 380 / 0 / 9; 420 / none / 9;
// 852 / none / 8; 886 / 0 / 8,9; 966 / 0 / 9; 971 / 0 / 8,9;
// 972 / 0 / 8,9. Italy (39) is the row whose national number may
// begin with 0 and keep it.
const TWO = new Int32Array([
  0, 8193, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  14342, -1, 0, -2, 0, -3, 0, 4102, 0, 0,
  8194, 4102, 6150, 4102, 4098, -4, 0, 0, -5, 32258,
  4102, 4102, -6, 0, 12294, 2050, 7174, 2050, 4098, 32262,
  0, 6150, 8194, 0, 0, 24582, 4098, 0, 0, 0,
  14342, 4102, 0, 0, 14342, 2050, 6150, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 12294, 14342, 0, 12294, -7, 24582, 0, -8, 0,
  8198, 8198, 12294, 0, 4102, 0, -9, -10, 0, 0,
]);
const THREE = new Int32Array([
  0, 0, 4103, 0, 0, 0, 0, 0, 0, 0, // 212
  0, 0, 0, 0, 10247, 0, 0, 0, 0, 0, // 234
  0, 0, 0, 0, 4103, 0, 0, 0, 0, 0, // 254
  0, 4099, 0, 7175, 0, 0, 0, 0, 0, 0, // 351, 353
  4103, 0, 0, 0, 0, 0, 0, 0, 0, 0, // 380
  4099, 0, 0, 0, 0, 0, 0, 0, 0, 0, // 420
  0, 0, 2051, 0, 0, 0, 0, 0, 0, 0, // 852
  0, 0, 0, 0, 0, 0, 6151, 0, 0, 0, // 886
  0, 0, 0, 0, 0, 0, 4103, 0, 0, 0, // 966
  0, 6151, 6151, 0, 0, 0, 0, 0, 0, 0, // 971, 972
]);

const INVALID = new Uint8Array([73, 78, 86, 65, 76, 73, 68, 10]);

// Check an extension tail starting at buf[i] (a letter or #). The
// marker is x, ext, ext., extension or #, in any mix of cases; then
// blanks, 1 to 6 digits, blanks, and the end of the line. Returns
// the index of the LF ending the line (or buf.length at end of
// file) for a good extension, and -1 for a tail of any other form.
function extensionEnd(buf, i, len) {
  const c = buf[i] | 32;
  if (c === 120 || c === 35) {
    i += 1; // x or #
  } else if (c === 101) {
    // e: must continue "xt", then either "ension" or an optional dot
    if (i + 2 >= len || (buf[i + 1] | 32) !== 120 || (buf[i + 2] | 32) !== 116) {
      return -1;
    }
    i += 3;
    if (
      i + 5 < len &&
      (buf[i] | 32) === 101 &&
      (buf[i + 1] | 32) === 110 &&
      (buf[i + 2] | 32) === 115 &&
      (buf[i + 3] | 32) === 105 &&
      (buf[i + 4] | 32) === 111 &&
      (buf[i + 5] | 32) === 110
    ) {
      i += 6; // extension
    } else if (i < len && buf[i] === 46) {
      i += 1; // ext.
    }
  } else {
    return -1;
  }
  while (i < len && (buf[i] === 32 || buf[i] === 9)) i += 1;
  let digits = 0;
  while (i < len && buf[i] >= 48 && buf[i] <= 57) {
    i += 1;
    digits += 1;
  }
  if (digits === 0 || digits > 6) return -1;
  while (i < len && (buf[i] === 32 || buf[i] === 9)) i += 1;
  if (i < len && buf[i] === 13) {
    if (i + 1 >= len || buf[i + 1] !== 10) return -1;
    i += 1; // CR of a CR LF line end
  }
  if (i < len && buf[i] !== 10) return -1;
  return i;
}

function normalize(buf) {
  const len = buf.length;
  // Answers go into one buffer, grown if a run of short lines (empty
  // lines answer INVALID) ever fills it. An answer is at most 16
  // bytes, so the check below leaves room for the next one.
  let out = Buffer.allocUnsafe(len + 64);
  let o = 0;
  // A line holds at most 64 characters, so 72 digit slots always
  // hold a line's digits; a longer line's count runs past the end,
  // its extra digits are dropped by the typed array, and the length
  // checks below reject it either way.
  const digits = new Uint8Array(72);
  let i = 0;

  while (i < len) {
    if (o + 16 > out.length) {
      const grown = Buffer.allocUnsafe(out.length * 2);
      out.copy(grown, 0, 0, o);
      out = grown;
    }
    let n = 0; // digits collected on this line
    let plus = 0;
    let bad = 0;

    // Scan one line, collecting its digits. A line already known
    // bad is skipped to its LF in a tight loop: nothing later on
    // it can change the answer.
    scan: for (;;) {
      if (i >= len) break;
      const c = buf[i];
      if (c >= 48 && c <= 57) {
        digits[n++] = c;
        i += 1;
      } else if (c === 32 || c === 9) {
        i += 1; // space or tab
      } else if (c === 10) {
        i += 1;
        break;
      } else if (c >= 40 && c <= 47) {
        // ( ) * + , - . / : brackets, hyphen, dot and slash are noise
        if (c === 43) {
          if (plus || n > 0) {
            bad = 1;
            while (i < len && buf[i] !== 10) i += 1;
            if (i < len) i += 1;
            break scan;
          }
          plus = 1;
        } else if (c === 42 || c === 44) {
          bad = 1; // asterisk or comma
          while (i < len && buf[i] !== 10) i += 1;
          if (i < len) i += 1;
          break scan;
        }
        i += 1;
      } else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 35) {
        const end = extensionEnd(buf, i, len);
        if (end < 0) {
          bad = 1;
          while (i < len && buf[i] !== 10) i += 1;
          if (i < len) i += 1;
        } else {
          i = end < len ? end + 1 : end;
        }
        break;
      } else if (c === 13 && i + 1 < len && buf[i + 1] === 10) {
        i += 2; // CR LF line end
        break;
      } else {
        bad = 1;
        while (i < len && buf[i] !== 10) i += 1;
        if (i < len) i += 1;
        break scan;
      }
    }

    // Read the collected digits by steps 3 to 7 of the brief.
    let start = -1; // index in digits where the calling code begins
    if (!bad && n > 0) {
      if (plus) {
        start = 0;
      } else if (digits[0] === 48) {
        if (n >= 2 && digits[1] === 48) {
          start = 2; // 00 international prefix
        } else if (n >= 3 && digits[1] === 49 && digits[2] === 49) {
          start = 3; // 011 international prefix
        }
        // Any other leading 0 names no country: INVALID.
      } else if (n === 10 && digits[0] >= 50) {
        start = -2; // ten digits: a North American national number
      } else {
        start = 0;
      }
    }

    if (start === -2) {
      out[o++] = 43;
      out[o++] = 49;
      for (let k = 0; k < 10; k += 1) out[o++] = digits[k];
      out[o++] = 10;
      continue;
    }

    let ok = 0;
    let trunkAt = -1; // index of a dropped trunk 0, if any
    if (start >= 0 && n - start >= 2) {
      const first = digits[start] - 48;
      let info = 0;
      if (first === 1) {
        info = TWO[1];
      } else if (first > 1) {
        info = TWO[first * 10 + (digits[start + 1] - 48)];
        if (info < 0) {
          info = n - start >= 3
            ? THREE[(-info - 1) * 10 + (digits[start + 2] - 48)]
            : 0;
        }
      }
      // first === 0: no calling code begins with 0, info stays 0.
      if (info > 0) {
        let t = start + (info & 3);
        if ((info & 4) !== 0 && t < n && digits[t] === 48) {
          trunkAt = t;
          t += 1;
        }
        const nationalLength = n - t;
        if (
          nationalLength >= 6 &&
          ((info >> (3 + nationalLength)) & 1) !== 0 &&
          (digits[t] !== 48 || (first === 3 && digits[start + 1] === 57)) &&
          (first !== 1 || digits[t] >= 50)
        ) {
          ok = 1;
        }
      }
    }

    if (ok) {
      out[o++] = 43;
      for (let k = start; k < n; k += 1) {
        if (k !== trunkAt) out[o++] = digits[k];
      }
      out[o++] = 10;
    } else {
      for (let k = 0; k < 8; k += 1) out[o++] = INVALID[k];
    }
  }
  return out.subarray(0, o);
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const name = readdirSync(inputDir)[0];
writeFileSync(
  outputDir + "/" + name.replace(/\.in$/, ".out"),
  normalize(readFileSync(inputDir + "/" + name)),
);
