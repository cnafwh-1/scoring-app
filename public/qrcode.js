/**
 * 轻量二维码生成器（零依赖）
 * 支持 QR Model 2、Byte 模式、纠错等级 L/M/Q/H、版本 1–20。
 * 暴露 window.QRCode = { makeMatrix, drawCanvas, toDataURL }
 */
(function (global) {
  'use strict';

  // 每块纠错码字数（索引 = 版本-1）
  var ECC = {
    L: [7,10,15,20,26,18,20,24,30,18,20,24,26,30,22,24,28,30,28,28],
    M: [10,16,26,18,24,16,18,22,22,26,30,22,22,24,24,28,28,26,26,26],
    Q: [13,22,18,26,18,24,18,22,20,24,28,26,24,20,30,24,28,28,26,30],
    H: [17,28,22,16,22,28,26,26,24,28,24,28,22,24,24,30,28,28,26,28]
  };
  // 纠错块数
  var BLOCKS = {
    L: [1,1,1,1,1,2,2,2,2,4,4,4,4,4,6,6,6,6,7,8],
    M: [1,1,1,2,2,4,4,4,5,5,5,8,9,9,10,10,11,13,14,16],
    Q: [1,1,2,2,4,4,6,6,8,8,8,10,12,16,12,17,16,18,21,20],
    H: [1,1,2,4,4,4,5,6,8,8,11,11,16,16,18,16,19,21,25,25]
  };
  // 总码字数
  var TOTAL = [26,44,70,100,134,172,196,242,292,346,404,466,532,581,655,733,815,901,991,1085];
  // 格式信息中纠错等级对应位
  var LEVEL_BITS = { L: 1, M: 0, Q: 3, H: 2 };

  // GF(256) 查找表
  var EXP = new Array(512), LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x; LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function rsDivisor(degree) {
    var result = new Array(degree - 1).fill(0);
    result.push(1);
    var root = 1;
    for (var i = 0; i < degree; i++) {
      for (var j = 0; j < result.length; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  }

  function rsRemainder(data, divisor) {
    var result = new Array(divisor.length).fill(0);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ result.shift();
      result.push(0);
      for (var j = 0; j < divisor.length; j++) {
        result[j] ^= gfMul(divisor[j], factor);
      }
    }
    return result;
  }

  function dataCapacity(version, level) {
    return TOTAL[version - 1] - ECC[level][version - 1] * BLOCKS[level][version - 1];
  }

  function chooseVersion(byteLen, level) {
    for (var v = 1; v <= 20; v++) {
      // 4bit mode + 8/16bit 长度 + 数据 + 4bit 结束符，向上取整到字节
      var lenBits = 4 + (v < 10 ? 8 : 16) + byteLen * 8;
      if (lenBits + 4 <= dataCapacity(v, level) * 8) return v;
    }
    throw new Error('二维码内容过长');
  }

  function encodeDataBytes(bytes, version, level) {
    var bits = [];
    function append(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    append(4, 4);
    append(bytes.length, version < 10 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) append(bytes[i], 8);
    var capacityBits = dataCapacity(version, level) * 8;
    append(0, Math.min(4, capacityBits - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);
    var out = [];
    for (var k = 0; k < bits.length; k += 8) {
      var v = 0;
      for (var j = 0; j < 8; j++) v = (v << 1) | bits[k + j];
      out.push(v);
    }
    for (var p = 0; out.length < dataCapacity(version, level); p++) {
      out.push(p % 2 === 0 ? 0xEC : 0x11);
    }
    return out;
  }

  function addEcc(data, version, level) {
    var numBlocks = BLOCKS[level][version - 1];
    var eccLen = ECC[level][version - 1];
    var rawTotal = TOTAL[version - 1];
    var shortBlockTotal = Math.floor(rawTotal / numBlocks);
    var numShortBlocks = numBlocks - rawTotal % numBlocks;
    var shortDataLen = shortBlockTotal - eccLen;
    var divisor = rsDivisor(eccLen);
    var blocks = [];
    var k = 0;
    for (var i = 0; i < numBlocks; i++) {
      var datLen = shortDataLen + (i < numShortBlocks ? 0 : 1);
      var dat = data.slice(k, k + datLen);
      k += datLen;
      blocks.push({ dat: dat, ecc: rsRemainder(dat, divisor) });
    }
    var result = [];
    var maxDat = blocks[0].dat.length;
    for (var a = 0; a < maxDat; a++) {
      for (var b = 0; b < numBlocks; b++) {
        if (a < blocks[b].dat.length) result.push(blocks[b].dat[a]);
      }
    }
    for (var c = 0; c < eccLen; c++) {
      for (var d = 0; d < numBlocks; d++) result.push(blocks[d].ecc[c]);
    }
    return result;
  }

  function getBit(x, i) { return ((x >>> i) & 1) !== 0; }

  function makeMatrix(text, level) {
    level = level || 'M';
    if (!ECC[level]) level = 'M';
    var bytes = new TextEncoder().encode(String(text));
    var version = chooseVersion(bytes.length, level);
    var codewords = addEcc(encodeDataBytes(bytes, version, level), version, level);
    var size = version * 4 + 17;

    var modules, isFunc;
    function reset() {
      modules = [];
      isFunc = [];
      for (var y = 0; y < size; y++) {
        modules.push(new Array(size).fill(false));
        isFunc.push(new Array(size).fill(false));
      }
    }
    function setFunc(x, y, dark) {
      if (x < 0 || x >= size || y < 0 || y >= size) return;
      modules[y][x] = !!dark;
      isFunc[y][x] = true;
    }
    function drawFinder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    }
    function drawAlignment(cx, cy) {
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
    function alignmentPositions(v) {
      if (v === 1) return [];
      var num = Math.floor(v / 7) + 2;
      var step = v === 32 ? 26 : Math.ceil((v * 4 + 4) / (num * 2 - 2)) * 2;
      var pos = [6];
      var p = size - 7;
      while (pos.length < num) {
        pos.splice(1, 0, p);
        p -= step;
      }
      return pos;
    }
    function drawFunction() {
      // 定位/定时图形
      for (var i = 0; i < size; i++) {
        setFunc(6, i, i % 2 === 0);
        setFunc(i, 6, i % 2 === 0);
      }
      drawFinder(3, 3);
      drawFinder(size - 4, 3);
      drawFinder(3, size - 4);
      var pos = alignmentPositions(version);
      for (var a = 0; a < pos.length; a++) {
        for (var b = 0; b < pos.length; b++) {
          if ((a === 0 && b === 0) || (a === 0 && b === pos.length - 1) || (a === pos.length - 1 && b === 0)) continue;
          drawAlignment(pos[a], pos[b]);
        }
      }
    }
    function drawVersion() {
      if (version < 7) return;
      var rem = version;
      for (var i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      var bits = (version << 12) | rem;
      for (var j = 0; j < 18; j++) {
        var a = size - 11 + j % 3, b = Math.floor(j / 3);
        setFunc(a, b, getBit(bits, j));
        setFunc(b, a, getBit(bits, j));
      }
    }
    function drawFormat(mask) {
      var data = (LEVEL_BITS[level] << 3) | mask;
      var rem = data;
      for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      var bits = ((data << 10) | rem) ^ 0x5412;
      for (var a = 0; a <= 5; a++) setFunc(8, a, getBit(bits, a));
      setFunc(8, 7, getBit(bits, 6));
      setFunc(8, 8, getBit(bits, 7));
      setFunc(7, 8, getBit(bits, 8));
      for (var b = 9; b < 15; b++) setFunc(14 - b, 8, getBit(bits, b));
      for (var c = 0; c < 8; c++) setFunc(size - 1 - c, 8, getBit(bits, c));
      for (var d = 8; d < 15; d++) setFunc(8, size - 15 + d, getBit(bits, d));
      setFunc(8, size - 8, true);
    }
    function drawCodewords() {
      var i = 0;
      for (var right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (var vert = 0; vert < size; vert++) {
          for (var j = 0; j < 2; j++) {
            var x = right - j;
            var upward = ((right + 1) & 2) === 0;
            var y = upward ? size - 1 - vert : vert;
            if (!isFunc[y][x] && i < codewords.length * 8) {
              modules[y][x] = getBit(codewords[i >>> 3], 7 - (i & 7));
              i++;
            }
          }
        }
      }
    }
    function maskBit(mask, x, y) {
      switch (mask) {
        case 0: return (x + y) % 2 === 0;
        case 1: return y % 2 === 0;
        case 2: return x % 3 === 0;
        case 3: return (x + y) % 3 === 0;
        case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
        case 5: return (x * y) % 2 + (x * y) % 3 === 0;
        case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
        case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
      }
      return false;
    }
    function applyMask(mask) {
      for (var y = 0; y < size; y++) {
        for (var x = 0; x < size; x++) {
          if (!isFunc[y][x] && maskBit(mask, x, y)) modules[y][x] = !modules[y][x];
        }
      }
    }
    function penalty() {
      var result = 0, n = size, x, y, i, j;
      function runPenalty(runLen) {
        if (runLen >= 5) return 3 + (runLen - 5);
        return 0;
      }
      for (i = 0; i < n; i++) {
        var rowColor = false, rowLen = 0;
        var colColor = false, colLen = 0;
        for (j = 0; j < n; j++) {
          if (modules[i][j] === rowColor) rowLen++;
          else { result += runPenalty(rowLen); rowColor = modules[i][j]; rowLen = 1; }
          if (modules[j][i] === colColor) colLen++;
          else { result += runPenalty(colLen); colColor = modules[j][i]; colLen = 1; }
        }
        result += runPenalty(rowLen);
        result += runPenalty(colLen);
      }
      for (y = 0; y < n - 1; y++) {
        for (x = 0; x < n - 1; x++) {
          var c = modules[y][x];
          if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) result += 3;
        }
      }
      var pattern = [true, false, true, true, true, false, true, false, false, false, false];
      for (y = 0; y < n; y++) {
        for (x = 0; x <= n - 11; x++) {
          var matchRow = true, matchCol = true;
          for (i = 0; i < 11; i++) {
            if (modules[y][x + i] !== pattern[i]) matchRow = false;
            if (modules[x + i][y] !== pattern[i]) matchCol = false;
          }
          if (matchRow) result += 40;
          if (matchCol) result += 40;
        }
      }
      var dark = 0;
      for (y = 0; y < n; y++) for (x = 0; x < n; x++) if (modules[y][x]) dark++;
      var k = Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1;
      result += k * 10;
      return result;
    }

    var best = null, minPenalty = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      reset();
      drawFunction();
      drawVersion();
      drawFormat(mask);
      drawCodewords();
      applyMask(mask);
      var p = penalty();
      if (p < minPenalty) { minPenalty = p; best = modules.map(function (row) { return row.slice(); }); }
    }
    return { modules: best, size: size, version: version, level: level, mask: minPenalty };
  }

  function drawCanvas(canvas, text, opts) {
    opts = opts || {};
    var qr = makeMatrix(text, opts.level || 'M');
    var quiet = opts.quiet == null ? 4 : opts.quiet;
    var scale = opts.scale || 8;
    var dim = (qr.size + quiet * 2) * scale;
    canvas.width = dim;
    canvas.height = dim;
    canvas.style.width = (opts.displaySize || dim) + 'px';
    canvas.style.height = (opts.displaySize || dim) + 'px';
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = opts.light || '#ffffff';
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = opts.dark || '#111827';
    for (var y = 0; y < qr.size; y++) {
      for (var x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
      }
    }
    return qr;
  }

  function toDataURL(text, opts) {
    var canvas = document.createElement('canvas');
    drawCanvas(canvas, text, opts);
    return canvas.toDataURL('image/png');
  }

  global.QRCode = { makeMatrix: makeMatrix, drawCanvas: drawCanvas, toDataURL: toDataURL };
})(window);
