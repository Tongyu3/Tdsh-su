/**
 * dsh-anywhere 客户端 UI（右侧边栏「dsh anywhere」+ 设置「Anywhere」）
 * Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
 *
 * 零第三方依赖：
 *   · 内置完整 ISO/IEC 18004 QR Code (Version 1~12, Byte Mode, ECC-M) SVG 生成器；
 *   · 移动端提供原生「扫码绑定」能力，直连 Camera2 + ZXing 实时扫码；
 *   · 设置页统一收口为单一「Anywhere」入口，右侧边栏保留「dsh anywhere」双栏文件与对话互传。
 */
window.__ModuleLoader__.load({
  id: "dsh-anywhere",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const react = require("react");
    const h = react.createElement;
    const PKG = "dsh-anywhere";
    const CLIENT_VER = "1.3.0";
    const CLIENT_ORIGIN = Object.freeze({
      plugin: PKG,
      version: CLIENT_VER,
      author: "Tongyu3",
      repo: "https://github.com/Tongyu3/dsh-anywhere",
      license: "MIT",
      signature: (typeof atob === "function"
        ? atob("ZHNobzovL1Rvbmd5dTMvZHNoLWFueXdoZXJlOk1JVDoyMDI2")
        : "dsho://Tongyu3/dsh-anywhere:MIT:2026"),
    });
    try {
      if (!Object.prototype.hasOwnProperty.call(window, "__dshAnywhereOrigin")) {
        Object.defineProperty(window, "__dshAnywhereOrigin", {
          value: CLIENT_ORIGIN,
          writable: false,
          configurable: false,
          enumerable: true,
        });
      }
    } catch {}

    // ═══════════════════════════════════════════════════════════════════════
    // 纯 JS 离线 QR Code 编码器（Version 1~12, ECC-M, Byte Mode, 零依赖）
    // ═══════════════════════════════════════════════════════════════════════
    const QR = (() => {
      // GF(256) 指数/对数表（本原多项式 0x11d）
      const EXP = new Uint8Array(512);
      const LOG = new Uint8Array(256);
      let x = 1;
      for (let i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
      }
      for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

      function gfMul(a, b) {
        return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
      }

      function rsPoly(ecLen) {
        let p = [1];
        for (let i = 0; i < ecLen; i++) {
          const next = new Array(p.length + 1).fill(0);
          const f = EXP[i];
          for (let j = 0; j < p.length; j++) {
            next[j] ^= p[j];
            next[j + 1] ^= gfMul(p[j], f);
          }
          p = next;
        }
        return p;
      }

      function rsEncode(data, ecLen) {
        const gen = rsPoly(ecLen);
        const rem = new Uint8Array(ecLen);
        for (let i = 0; i < data.length; i++) {
          const factor = data[i] ^ rem[0];
          for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
          rem[ecLen - 1] = 0;
          if (factor !== 0) {
            for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
          }
        }
        return rem;
      }

      // Version 1..12, ECC Level M: [totalDataCodewords, ecPerBlock, [[blockCount, dataPerBlock], ...]]
      const VER_M = [
        null,
        [16,  10, [[1, 16]]],
        [28,  16, [[1, 28]]],
        [44,  26, [[1, 44]]],
        [64,  18, [[2, 32]]],
        [86,  24, [[2, 43]]],
        [108, 16, [[4, 27]]],
        [124, 18, [[4, 31]]],
        [154, 22, [[2, 38], [2, 39]]],
        [182, 22, [[3, 36], [2, 37]]],
        [216, 26, [[4, 43], [1, 44]]],
        [254, 30, [[1, 50], [4, 51]]],
        [290, 22, [[6, 36], [2, 37]]],
      ];

      const ALIGN_POS = [
        null,
        [],
        [6, 18],
        [6, 22],
        [6, 26],
        [6, 30],
        [6, 34],
        [6, 22, 38],
        [6, 24, 42],
        [6, 26, 46],
        [6, 28, 50],
        [6, 30, 54],
        [6, 32, 58],
      ];

      function utf8Bytes(str) {
        if (typeof TextEncoder !== "undefined") return Array.from(new TextEncoder().encode(str));
        const out = [];
        for (let i = 0; i < str.length; i++) {
          let c = str.charCodeAt(i);
          if (c < 0x80) out.push(c);
          else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
          else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        }
        return out;
      }

      function bchFormat(mask) {
        // ECC Level M = 00 -> 5-bit data = (0 << 3) | mask
        const data = mask & 7;
        let rem = data << 10;
        for (let i = 4; i >= 0; i--) {
          if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
        }
        return ((data << 10) | rem) ^ 0x5412;
      }

      function bchVersion(ver) {
        let rem = ver << 12;
        for (let i = 5; i >= 0; i--) {
          if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
        }
        return (ver << 12) | rem;
      }

      function encode(text) {
        const bytes = utf8Bytes(String(text || ""));
        let ver = 0;
        for (let v = 1; v < VER_M.length; v++) {
          const cap = VER_M[v][0];
          const countBits = v < 10 ? 8 : 16;
          const needBytes = Math.ceil((4 + countBits + bytes.length * 8) / 8);
          if (needBytes <= cap) { ver = v; break; }
        }
        if (!ver) return null;

        const [totalData, ecPerBlock, groups] = VER_M[ver];
        const bits = [];
        const pushBits = (val, len) => {
          for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
        };
        pushBits(0x4, 4); // Byte mode
        pushBits(bytes.length, ver < 10 ? 8 : 16);
        for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
        const maxBits = totalData * 8;
        pushBits(0, Math.min(4, maxBits - bits.length));
        while (bits.length % 8 !== 0) bits.push(0);
        const codewords = [];
        for (let i = 0; i < bits.length; i += 8) {
          let b = 0;
          for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
          codewords.push(b);
        }
        let padToggle = 0;
        while (codewords.length < totalData) {
          codewords.push(padToggle ? 0x11 : 0xec);
          padToggle ^= 1;
        }

        // 分块 RS 纠错 + 交织
        const dataBlocks = [];
        const ecBlocks = [];
        let cursor = 0;
        for (const [count, dc] of groups) {
          for (let i = 0; i < count; i++) {
            const blk = codewords.slice(cursor, cursor + dc);
            cursor += dc;
            dataBlocks.push(blk);
            ecBlocks.push(rsEncode(blk, ecPerBlock));
          }
        }
        const finalBytes = [];
        const maxDc = Math.max(...dataBlocks.map((b) => b.length));
        for (let i = 0; i < maxDc; i++) {
          for (const b of dataBlocks) if (i < b.length) finalBytes.push(b[i]);
        }
        for (let i = 0; i < ecPerBlock; i++) {
          for (const e of ecBlocks) finalBytes.push(e[i]);
        }

        const size = ver * 4 + 17;
        const mod = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
        const setFunc = (r, c, dark) => {
          if (r < 0 || r >= size || c < 0 || c >= size) return;
          mod[r][c] = dark ? 1 : 0;
          isFunc[r][c] = 1;
        };

        // 三个定位符 + 分隔符
        const drawFinder = (r0, c0) => {
          for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
              const r = r0 + dr, c = c0 + dc;
              if (r < 0 || r >= size || c < 0 || c >= size) continue;
              const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
              const dark = inOuter && (
                dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
                (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
              );
              setFunc(r, c, dark);
            }
          }
        };
        drawFinder(0, 0);
        drawFinder(0, size - 7);
        drawFinder(size - 7, 0);

        // 对齐图案
        const ap = ALIGN_POS[ver];
        for (let i = 0; i < ap.length; i++) {
          for (let j = 0; j < ap.length; j++) {
            const r = ap[i], c = ap[j];
            if (isFunc[r][c]) continue;
            for (let dr = -2; dr <= 2; dr++) {
              for (let dc = -2; dc <= 2; dc++) {
                const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
                setFunc(r + dr, c + dc, dark);
              }
            }
          }
        }

        // 时序线 + Dark Module
        for (let i = 8; i < size - 8; i++) {
          if (!isFunc[6][i]) setFunc(6, i, (i & 1) === 0);
          if (!isFunc[i][6]) setFunc(i, 6, (i & 1) === 0);
        }
        setFunc(size - 8, 8, true);

        // 预留格式信息区
        for (let i = 0; i < 9; i++) {
          if (i !== 6) {
            isFunc[8][i] = 1;
            isFunc[i][8] = 1;
          }
        }
        for (let i = 0; i < 8; i++) {
          isFunc[8][size - 1 - i] = 1;
          isFunc[size - 1 - i][8] = 1;
        }
        // 预留版本信息区（V >= 7）
        if (ver >= 7) {
          const vb = bchVersion(ver);
          for (let i = 0; i < 18; i++) {
            const bit = (vb >> i) & 1;
            const a = Math.floor(i / 3);
            const b = size - 11 + (i % 3);
            setFunc(a, b, !!bit);
            setFunc(b, a, !!bit);
          }
        }

        // 写入数据位（蛇形从右下向上下交替）
        let bitIdx = 0;
        const totalBits = finalBytes.length * 8;
        let upward = true;
        for (let right = size - 1; right >= 1; right -= 2) {
          if (right === 6) right = 5;
          for (let step = 0; step < size; step++) {
            const r = upward ? (size - 1 - step) : step;
            for (let dx = 0; dx < 2; dx++) {
              const c = right - dx;
              if (isFunc[r][c]) continue;
              let bit = 0;
              if (bitIdx < totalBits) {
                bit = (finalBytes[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
                bitIdx++;
              }
              mod[r][c] = bit;
            }
          }
          upward = !upward;
        }

        const maskFn = [
          (r, c) => ((r + c) & 1) === 0,
          (r) => (r & 1) === 0,
          (r, c) => (c % 3) === 0,
          (r, c) => ((r + c) % 3) === 0,
          (r, c) => (((r >> 1) + Math.floor(c / 3)) & 1) === 0,
          (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
          (r, c) => ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0,
          (r, c) => ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0,
        ];

        function applyFormat(grid, m) {
          const fb = bchFormat(m);
          for (let i = 0; i <= 5; i++) grid[8][i] = (fb >> (14 - i)) & 1;
          grid[8][7] = (fb >> 8) & 1;
          grid[8][8] = (fb >> 7) & 1;
          grid[7][8] = (fb >> 6) & 1;
          for (let i = 9; i < 15; i++) grid[14 - i][8] = (fb >> (14 - i)) & 1;
          for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (fb >> i) & 1;
          for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = (fb >> (14 - i)) & 1;
          grid[size - 8][8] = 1;
        }

        function penalty(g) {
          let p = 0;
          for (let r = 0; r < size; r++) {
            let run = 1;
            for (let c = 1; c < size; c++) {
              if (g[r][c] === g[r][c - 1]) run++;
              else { if (run >= 5) p += run - 2; run = 1; }
            }
            if (run >= 5) p += run - 2;
          }
          for (let c = 0; c < size; c++) {
            let run = 1;
            for (let r = 1; r < size; r++) {
              if (g[r][c] === g[r - 1][c]) run++;
              else { if (run >= 5) p += run - 2; run = 1; }
            }
            if (run >= 5) p += run - 2;
          }
          let dark = 0;
          for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
              if (g[r][c]) dark++;
              if (r + 1 < size && c + 1 < size) {
                const s = g[r][c] + g[r][c + 1] + g[r + 1][c] + g[r + 1][c + 1];
                if (s === 0 || s === 4) p += 3;
              }
            }
          }
          // Rule 3: 避免在数据区形成伪定位符 1:1:3:1:1 + 4 格白边（每处 +40）
          for (let r = 0; r < size; r++) {
            for (let c = 0; c <= size - 11; c++) {
              const h1 = g[r][c] && !g[r][c+1] && g[r][c+2] && g[r][c+3] && g[r][c+4] && !g[r][c+5] && g[r][c+6] && !g[r][c+7] && !g[r][c+8] && !g[r][c+9] && !g[r][c+10];
              const h2 = !g[r][c] && !g[r][c+1] && !g[r][c+2] && !g[r][c+3] && g[r][c+4] && !g[r][c+5] && g[r][c+6] && g[r][c+7] && g[r][c+8] && !g[r][c+9] && g[r][c+10];
              if (h1 || h2) p += 40;
            }
          }
          for (let c = 0; c < size; c++) {
            for (let r = 0; r <= size - 11; r++) {
              const v1 = g[r][c] && !g[r+1][c] && g[r+2][c] && g[r+3][c] && g[r+4][c] && !g[r+5][c] && g[r+6][c] && !g[r+7][c] && !g[r+8][c] && !g[r+9][c] && !g[r+10][c];
              const v2 = !g[r][c] && !g[r+1][c] && !g[r+2][c] && !g[r+3][c] && g[r+4][c] && !g[r+5][c] && g[r+6][c] && g[r+7][c] && g[r+8][c] && !g[r+9][c] && g[r+10][c];
              if (v1 || v2) p += 40;
            }
          }
          const pct = Math.abs(Math.round((dark * 100) / (size * size)) - 50);
          p += Math.floor(pct / 5) * 10;
          return p;
        }

        let bestGrid = null;
        let bestScore = Infinity;
        for (let m = 0; m < 8; m++) {
          const g = Array.from({ length: size }, (_, r) => {
            const row = new Uint8Array(size);
            for (let c = 0; c < size; c++) {
              row[c] = isFunc[r][c] ? mod[r][c] : (mod[r][c] ^ (maskFn[m](r, c) ? 1 : 0));
            }
            return row;
          });
          applyFormat(g, m);
          const sc = penalty(g);
          if (sc < bestScore) { bestScore = sc; bestGrid = g; }
        }
        return { size, grid: bestGrid };
      }

      return { encode };
    })();

    // ═══════════════════════════════════════════════════════════════════════
    // 宿主 HTTP API 封装（双通道自动探测：/anywhere/api [webServer] + /api/dsh-anywhere [connection.fetch]）
    // ═══════════════════════════════════════════════════════════════════════
    let activeEndpoint = null;
    async function callEndpoint(ep, op, body) {
      const url = new URL(`${ep}?op=${encodeURIComponent(op)}`, document.baseURI).href;
      const payload = body === undefined ? { op } : { op, ...body };
      const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        if (data && typeof data === "object" && ("ok" in data || "self" in data)) {
          return { hit: true, data };
        }
      } catch {}
      return { hit: false, data: { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 120)}` } };
    }

    async function api(op, body) {
      const defaults = ["/anywhere/api", "/api/dsh-anywhere"];
      const list = activeEndpoint
        ? [activeEndpoint, ...defaults.filter((x) => x !== activeEndpoint)]
        : defaults;
      let last = { ok: false, error: "无法连接远程遥控后端服务，请确认插件已启用并重启 DSH" };
      for (const ep of list) {
        try {
          const r = await callEndpoint(ep, op, body);
          if (r.hit) {
            activeEndpoint = ep;
            return r.data;
          }
          last = r.data;
        } catch (e) {
          last = { ok: false, error: e?.message || String(e) };
        }
      }
      return last;
    }

    function hasNativeQrScan() {
      return !!(window.DshAndroid && typeof window.DshAndroid.scanQrCode === "function");
    }

    function QrSvg({ value, px }) {
      const encoded = react.useMemo(() => QR.encode(value), [value]);
      if (!encoded) {
        return h("div", { style: { fontSize: 12, opacity: 0.7, padding: 12 } }, "绑定码过长，请使用下方复制口令");
      }
      const { size, grid } = encoded;
      const pad = 4;
      const total = size + pad * 2;
      const paths = [];
      for (let r = 0; r < size; r++) {
        let start = -1;
        for (let c = 0; c <= size; c++) {
          const on = c < size && grid[r][c] === 1;
          if (on && start < 0) start = c;
          else if (!on && start >= 0) {
            paths.push(`M${start + pad},${r + pad}h${c - start}v1h-${c - start}z`);
            start = -1;
          }
        }
      }
      return h("svg", {
        width: px || 184,
        height: px || 184,
        viewBox: `0 0 ${total} ${total}`,
        shapeRendering: "crispEdges",
        style: { display: "block", background: "#FFFFFF", borderRadius: 10, boxShadow: "0 2px 10px rgba(0,0,0,.18)" },
      },
        h("rect", { x: 0, y: 0, width: total, height: total, fill: "#FFFFFF" }),
        h("path", { d: paths.join(""), fill: "#111111" })
      );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 极简线条图标集（1.6px stroke SVG，全界面统一零 Emoji）
    // ═══════════════════════════════════════════════════════════════════════
    function svgIcon(paths, size = 14) {
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.75,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        style: { display: "block", flex: "0 0 auto" },
      }, paths.map((d, i) => (
        typeof d === "string"
          ? h("path", { key: i, d })
          : h(d.t, Object.assign({ key: i }, d.p))
      )));
    }

    const Ico = {
      folder: (sz) => svgIcon(["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"], sz),
      file: (sz) => svgIcon(["M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z", "M14 3v5h5"], sz),
      image: (sz) => svgIcon([{ t: "rect", p: { x: 3, y: 4, width: 18, height: 16, rx: 2 } }, { t: "circle", p: { cx: 8.5, cy: 9.5, r: 1.5 } }, "M21 15l-5-5L5 20"], sz),
      chat: (sz) => svgIcon(["M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"], sz),
      up: (sz) => svgIcon(["M12 19V5", "M5 12l7-7 7 7"], sz),
      refresh: (sz) => svgIcon(["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"], sz),
      plus: (sz) => svgIcon(["M12 5v14", "M5 12h14"], sz),
      search: (sz) => svgIcon([{ t: "circle", p: { cx: 11, cy: 11, r: 7 } }, "M21 21l-4.35-4.35"], sz),
      right: (sz) => svgIcon(["M5 12h14", "M13 6l6 6-6 6"], sz),
      left: (sz) => svgIcon(["M19 12H5", "M11 6l-6 6 6 6"], sz),
      eye: (sz) => svgIcon(["M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z", { t: "circle", p: { cx: 12, cy: 12, r: 2.5 } }], sz),
      trash: (sz) => svgIcon(["M3 6h18", "M8 6V4h8v2", "M6 6l1 14h10l1-14"], sz),
      edit: (sz) => svgIcon(["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"], sz),
      expand: (sz) => svgIcon(["M15 3h6v6", "M9 21H3v-6", "M21 3l-7 7", "M3 21l7-7"], sz),
      close: (sz) => svgIcon(["M18 6L6 18", "M6 6l12 12"], sz),
      chevDown: (sz) => svgIcon(["M6 9l6 6 6-6"], sz),
      chevUp: (sz) => svgIcon(["M18 15l-6-6-6 6"], sz),
      sliders: (sz) => svgIcon(["M4 6h16", "M4 12h16", "M4 18h16", { t: "circle", p: { cx: 9, cy: 6, r: 2 } }, { t: "circle", p: { cx: 15, cy: 12, r: 2 } }, { t: "circle", p: { cx: 10, cy: 18, r: 2 } }], sz),
      transfer: (sz) => svgIcon(["M7 10l5-5 5 5", "M12 5v9", "M17 14l-5 5-5-5", "M12 19v-9"], sz),
      phone: (sz) => svgIcon([{ t: "rect", p: { x: 6, y: 2.5, width: 12, height: 19, rx: 2.2 } }, "M10.5 18h3"], sz),
      laptop: (sz) => svgIcon([{ t: "rect", p: { x: 3.5, y: 4.5, width: 17, height: 11.5, rx: 1.8 } }, "M2 19h20"], sz),
      scan: (sz) => svgIcon(["M4 8V5a1 1 0 0 1 1-1h3", "M16 4h3a1 1 0 0 1 1 1v3", "M20 16v3a1 1 0 0 1-1 1h-3", "M8 20H5a1 1 0 0 1-1-1v-3", "M7 12h10"], sz),
      copy: (sz) => svgIcon([{ t: "rect", p: { x: 9, y: 9, width: 11, height: 11, rx: 2 } }, "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"], sz),
      check: (sz) => svgIcon(["M5 13l4 4L19 7"], sz),
      send: (sz) => svgIcon(["M22 2L11 13", "M22 2l-7 20-4-9-9-4z"], sz),
      shield: (sz) => svgIcon(["M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"], sz),
      server: (sz) => svgIcon([{ t: "rect", p: { x: 3, y: 4, width: 18, height: 6, rx: 1.5 } }, { t: "rect", p: { x: 3, y: 14, width: 18, height: 6, rx: 1.5 } }, "M7 7h.01", "M7 17h.01"], sz),
      star: (sz) => svgIcon(["M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.9z"], sz),
      activity: (sz) => svgIcon(["M3 12h4l2.5-6 4 12 2.5-6H21"], sz),
    };

    const LAST_PEER_KEY = "dsh-anywhere.lastPeer";
    function readSavedPeer() {
      try { return localStorage.getItem(LAST_PEER_KEY) || ""; } catch { return ""; }
    }
    function writeSavedPeer(pid) {
      try { if (pid) localStorage.setItem(LAST_PEER_KEY, pid); } catch {}
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 设置页主体：设置 → Anywhere（唯一收口入口，极简线条风格）
    // ═══════════════════════════════════════════════════════════════════════
    const SETTINGS_CSS = `
.daw-s{display:flex;flex-direction:column;gap:12px;padding-bottom:20px;font-size:13px;max-width:760px}
.daw-s-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:4px}
.daw-s-brand{display:flex;align-items:center;gap:8px;min-width:0}
.daw-s-card{border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.22));border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:10px;background:rgba(128,128,128,.02)}
.daw-s-ctitle{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.daw-s-h{font-size:13.5px;font-weight:600;display:inline-flex;align-items:center;gap:6px}
.daw-s-sub{font-size:12px;opacity:.65;line-height:1.5}
.daw-s-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.daw-s-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid rgba(128,128,128,.22)}
.daw-s-seg{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:3px;border-radius:10px;background:rgba(128,128,128,.09)}
.daw-s-segbtn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 10px;border-radius:7px;border:1px solid transparent;background:transparent;color:inherit;font-size:12.5px;font-weight:500;cursor:pointer;opacity:.7;transition:all .12s}
.daw-s-segbtn.on{background:rgba(37,99,235,.15);border-color:rgba(37,99,235,.42);opacity:1;font-weight:600}
.daw-s-input{flex:1;min-width:130px;padding:7px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));background:rgba(128,128,128,.04);color:inherit;font-size:12.5px;outline:none}
.daw-s-input:focus{border-color:#2563EB}
.daw-s-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:6px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));background:transparent;color:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background .12s}
.daw-s-btn:hover{background:rgba(128,128,128,.1)}
.daw-s-btn.pri{background:#2563EB;border-color:#2563EB;color:#fff}
.daw-s-btn.pri:hover{background:#1D4ED8}
.daw-s-btn.dng{color:#EF4444;border-color:rgba(239,68,68,.38)}
.daw-s-btn:disabled{opacity:.42;cursor:not-allowed}
.daw-s-pair{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.daw-s-pair-info{flex:1;min-width:210px;display:flex;flex-direction:column;gap:9px}
.daw-s-check{display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;user-select:none;padding:2px 0}
.daw-s-peer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 10px;border-radius:10px;border:1px solid rgba(128,128,128,.2);flex-wrap:wrap;background:rgba(128,128,128,.02)}
.daw-s-toast{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:8px 11px;border-radius:9px;font-size:12px;background:rgba(37,99,235,.1);border:1px solid rgba(37,99,235,.28);line-height:1.5;word-break:break-word;white-space:pre-wrap}
.daw-s-toast.err{background:rgba(239,68,68,.1);border-color:rgba(239,68,68,.32)}
.daw-s-pre{margin:0;padding:8px 10px;border-radius:8px;background:rgba(128,128,128,.1);font-size:11.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto;font-family:inherit}
.daw-s-origin{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:2px 4px;font-size:11px;opacity:.5}
@media (max-width: 560px){
  .daw-s-pair{flex-direction:column;align-items:center}
  .daw-s-pair-info{width:100%;min-width:0}
}
`;

    function AnywhereSettings() {
      const [snap, setSnap] = react.useState(null);
      const [err, setErr] = react.useState("");
      const [notice, setNotice] = react.useState(null); // { text, isErr }
      const [nameInput, setNameInput] = react.useState("");
      const [bindInput, setBindInput] = react.useState("");
      const [relayInput, setRelayInput] = react.useState("");
      const [showHistory, setShowHistory] = react.useState(false);
      const [showAdv, setShowAdv] = react.useState(false);
      const [confirmReset, setConfirmReset] = react.useState(false);
      const [confirmUnbind, setConfirmUnbind] = react.useState("");
      const [copiedKey, setCopiedKey] = react.useState(false);
      const [pingMap, setPingMap] = react.useState({});
      const [testTask, setTestTask] = react.useState("");
      const [testTarget, setTestTarget] = react.useState("");
      const [expandedTask, setExpandedTask] = react.useState(0);
      const [busy, setBusy] = react.useState(false);
      const nameDirty = react.useRef(false);
      const relayDirty = react.useRef(false);

      const showTip = react.useCallback((text, isErr = false) => {
        setNotice(text ? { text: String(text), isErr: !!isErr } : null);
      }, []);

      const load = react.useCallback(async (silent) => {
        try {
          const r = await api("state");
          if (r && r.ok) {
            setSnap(r);
            setErr("");
            if (!nameDirty.current) setNameInput(r.self?.name || "");
            if (!relayDirty.current) setRelayInput(r.relay?.relayUrl || "");
          } else if (!silent) {
            setErr(r?.error || "读取 Anywhere 状态失败");
          }
        } catch (e) {
          if (!silent) setErr(String(e && e.message ? e.message : e));
        }
      }, []);

      react.useEffect(() => {
        load(false);
        const tick = () => {
          if (typeof document !== "undefined" && document.hidden) return;
          load(true);
        };
        const t = setInterval(tick, 4500);
        const onVis = () => { if (!document.hidden) load(true); };
        try { document.addEventListener("visibilitychange", onVis); } catch {}
        return () => {
          clearInterval(t);
          try { document.removeEventListener("visibilitychange", onVis); } catch {}
        };
      }, [load]);

      const doBind = react.useCallback(async (rawCode) => {
        const text = String(rawCode || "").trim();
        if (!text) { showTip("请先扫码或粘贴绑定口令", true); return; }
        setBusy(true);
        showTip("正在解析并建立加密频道…");
        try {
          const r = await api("bind", { uri: text });
          if (r && r.ok) {
            setSnap(r);
            setBindInput("");
            relayDirty.current = false;
            setRelayInput(r.relay?.relayUrl || "");
            showTip(`绑定成功${r.boundPeerHint ? `，已加入「${r.boundPeerHint}」的加密频道` : ""}，正在等待对端握手…`);
            setTimeout(() => load(true), 1200);
          } else {
            showTip("绑定失败：" + (r?.error || "未知错误"), true);
          }
        } finally {
          setBusy(false);
        }
      }, [load, showTip]);

      // 接收移动端原生扫码结果回调 window.__dshQrResult(text)
      react.useEffect(() => {
        const prev = window.__dshQrResult;
        window.__dshQrResult = (scanned) => {
          if (!scanned) {
            showTip("已取消扫码");
            return;
          }
          setBindInput(String(scanned));
          doBind(String(scanned));
        };
        return () => { window.__dshQrResult = prev; };
      }, [doBind, showTip]);

      const saveConfig = async (patch, tip) => {
        setBusy(true);
        try {
          const r = await api("config", patch);
          if (r && r.ok) {
            setSnap(r);
            if (tip) showTip(tip);
          } else {
            showTip("保存失败：" + (r?.error || "未知错误"), true);
          }
        } finally {
          setBusy(false);
        }
      };

      const startNativeScan = () => {
        try {
          if (hasNativeQrScan()) {
            showTip("正在打开扫码相机…");
            window.DshAndroid.scanQrCode();
          } else {
            showTip("当前环境不支持原生相机扫码，请使用移动端扫码或粘贴口令", true);
          }
        } catch (e) {
          showTip("拉起扫码失败：" + (e?.message || e), true);
        }
      };

      const decodeImageFile = async (ev) => {
        const file = ev.target?.files?.[0];
        ev.target.value = "";
        if (!file) return;
        if (typeof window.BarcodeDetector !== "function") {
          showTip("当前浏览器不支持图片识别，请扫码或粘贴绑定口令", true);
          return;
        }
        try {
          const bmp = await createImageBitmap(file);
          const det = new window.BarcodeDetector({ formats: ["qr_code"] });
          const res = await det.detect(bmp);
          if (res && res[0] && res[0].rawValue) {
            await doBind(res[0].rawValue);
          } else {
            showTip("图片中未识别到二维码", true);
          }
        } catch (e) {
          showTip("识别图片失败：" + (e?.message || e), true);
        }
      };

      const copyPairing = async () => {
        const uri = snap?.pairing?.uri;
        if (!uri) return;
        try {
          await navigator.clipboard.writeText(uri);
          setCopiedKey(true);
          setTimeout(() => setCopiedKey(false), 2000);
          showTip("已复制绑定口令（含端到端密钥，请仅用于自己的设备）");
        } catch {
          showTip("绑定口令：" + uri);
        }
      };

      const doPing = async (peer) => {
        setPingMap((m) => Object.assign({}, m, { [peer.deviceId]: "…" }));
        const r = await api("ping", { deviceId: peer.deviceId });
        if (r && r.ok) {
          setPingMap((m) => Object.assign({}, m, { [peer.deviceId]: `${r.ms} ms` }));
          showTip(`「${peer.name}」在线，端到端加密往返 ${r.ms} ms`);
          load(true);
        } else {
          setPingMap((m) => Object.assign({}, m, { [peer.deviceId]: "超时" }));
          showTip(`「${peer.name}」无响应：${r?.error || "离线"}`, true);
        }
      };

      const doTestAsk = async () => {
        const q = testTask.trim();
        if (!q) return;
        setBusy(true);
        showTip("正在通过加密中继派发测试指令…");
        try {
          const r = await api("ask", { target: testTarget, task: q, timeoutSec: 120 });
          if (r && r.ok) {
            showTip(`来自「${r.peer?.name}」（${((r.ms || 0) / 1000).toFixed(1)}s）：\n` + (r.result?.transcript || r.result?.text || "已完成"));
            setTestTask("");
            setShowHistory(true);
            setExpandedTask(0);
            load(true);
          } else {
            showTip("执行失败：" + (r?.error || "未知错误"), true);
          }
        } finally {
          setBusy(false);
        }
      };

      if (err && !snap) {
        return h("div", { className: "daw-s", "data-daw-origin": "Tongyu3/dsh-anywhere" },
          h("style", null, SETTINGS_CSS),
          h("div", { className: "daw-s-toast err" }, err),
          h("div", null, h("button", { className: "daw-s-btn", onClick: () => load(false) }, Ico.refresh(13), "重试连接"))
        );
      }
      if (!snap) {
        return h("div", { style: { padding: 16, fontSize: 12.5, opacity: 0.65 } }, "正在加载 Anywhere 状态…");
      }

      const self = snap.self || {};
      const relay = snap.relay || {};
      const peers = snap.peers || [];
      const origin = snap.origin || CLIENT_ORIGIN;
      const connected = relay.status === "connected";
      const dotColor = connected ? "#10B981" : (relay.status === "connecting" ? "#F59E0B" : "#EF4444");
      const statusLabel = connected ? "已在线" : (relay.status === "connecting" ? "连接中" : "未连接");
      const recentTasks = snap.recentTasks || [];
      const activeOutbound = snap.activeOutbound || [];
      const activeInbound = snap.activeInbound || [];

      const saveName = () => {
        nameDirty.current = false;
        saveConfig(
          { name: nameInput.trim() || (self.role === "phone" ? "我的手机" : "我的电脑") },
          "已更新设备名称"
        );
      };

      return h("div", { className: "daw-s", "data-daw-origin": "Tongyu3/dsh-anywhere" },
        h("style", null, SETTINGS_CSS),

        // 顶栏：状态 + 快捷打开双栏浮层 + 刷新
        h("div", { className: "daw-s-head" },
          h("div", { className: "daw-s-brand" },
            h(AnywhereGuideIcon),
            h("span", { style: { fontSize: 15, fontWeight: 600, letterSpacing: "-0.01em" } }, "dsh anywhere"),
            h("span", { className: "daw-s-pill" },
              h("span", { style: { width: 7, height: 7, borderRadius: "50%", background: dotColor, display: "inline-block" } }),
              statusLabel
            )
          ),
          h("div", { className: "daw-s-row" },
            h("button", { className: "daw-s-btn", onClick: () => openDualFileManager("") }, Ico.folder(13), "文件互传"),
            h("button", { className: "daw-s-btn", onClick: () => openDualSessionManager("") }, Ico.chat(13), "对话互传"),
            h("button", {
              className: "daw-s-btn",
              title: "刷新在线状态",
              onClick: async () => { await api("refresh", {}); load(false); showTip("已发送在线探测"); },
            }, Ico.refresh(13), "刷新")
          )
        ),

        notice
          ? h("div", { className: "daw-s-toast" + (notice.isErr ? " err" : "") },
              h("span", { style: { flex: 1 } }, notice.text),
              h("button", {
                className: "daw-s-btn",
                style: { padding: "2px 4px", border: "none" },
                onClick: () => setNotice(null),
              }, Ico.close(12))
            )
          : null,

        // 1. 设备身份与权限
        h("div", { className: "daw-s-card" },
          h("div", { className: "daw-s-ctitle" },
            h("span", { className: "daw-s-h" }, self.role === "phone" ? Ico.phone(14) : Ico.laptop(14), "本机身份与权限"),
            h("span", { className: "daw-s-sub" }, "对端可直接说「用电脑」「用手机」或设备名触发遥控")
          ),
          h("div", { className: "daw-s-seg" },
            h("button", {
              type: "button",
              className: "daw-s-segbtn" + (self.role === "phone" ? " on" : ""),
              onClick: () => saveConfig({ role: "phone" }, "已将本机角色设为手机"),
            }, Ico.phone(14), "手机"),
            h("button", {
              type: "button",
              className: "daw-s-segbtn" + (self.role !== "phone" ? " on" : ""),
              onClick: () => saveConfig({ role: "pc" }, "已将本机角色设为电脑"),
            }, Ico.laptop(14), "电脑")
          ),
          h("div", { className: "daw-s-row" },
            h("input", {
              className: "daw-s-input",
              value: nameInput,
              placeholder: "自定义设备名（如：工作室 PC / 主力手机）",
              onChange: (e) => { nameDirty.current = true; setNameInput(e.target.value); },
              onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveName(); },
            }),
            h("button", { className: "daw-s-btn pri", disabled: busy, onClick: saveName }, "保存名称")
          ),
          h("label", { className: "daw-s-check" },
            h("input", {
              type: "checkbox",
              checked: self.allowRemote !== false,
              onChange: (e) => saveConfig({ allowRemote: e.target.checked }, e.target.checked ? "已允许被远程遥控" : "已关闭被远程遥控"),
            }),
            "允许已绑定设备远程遥控本机 DSH（自动批准工具权限）"
          ),
          h("label", { className: "daw-s-check" },
            h("input", {
              type: "checkbox",
              checked: self.allowRemoteFiles !== false,
              onChange: (e) => saveConfig({ allowRemoteFiles: e.target.checked }, e.target.checked ? "已允许远程浏览与互传文件" : "已关闭远程文件访问"),
            }),
            "允许已绑定设备在右侧栏「dsh anywhere」互传文件与对话"
          )
        ),

        // 2. 扫码绑定
        h("div", { className: "daw-s-card" },
          h("div", { className: "daw-s-ctitle" },
            h("span", { className: "daw-s-h" }, Ico.scan(14), "设备配对"),
            h("span", { className: "daw-s-pill" }, Ico.shield(11), "AES-256-GCM 端到端加密")
          ),
          h("div", { className: "daw-s-pair" },
            h(QrSvg, { value: snap.pairing?.uri || "", px: 164 }),
            h("div", { className: "daw-s-pair-info" },
              h("div", { className: "daw-s-sub" },
                hasNativeQrScan()
                  ? "在电脑端打开「设置 → Anywhere」展示二维码，点击下方扫码即可跨网直连。"
                  : "使用移动端 DSH 打开「设置 → Anywhere」扫码，或复制绑定口令粘贴到另一台设备（无需同一局域网）。"
              ),
              h("div", { className: "daw-s-row" },
                hasNativeQrScan()
                  ? h("button", { className: "daw-s-btn pri", disabled: busy, onClick: startNativeScan }, Ico.scan(13), "扫码绑定")
                  : null,
                h("button", { className: "daw-s-btn", onClick: copyPairing }, copiedKey ? Ico.check(13) : Ico.copy(13), copiedKey ? "已复制" : "复制口令"),
                typeof window.BarcodeDetector === "function"
                  ? h("label", { className: "daw-s-btn", style: { display: "inline-flex" } },
                      Ico.image(13), "选图识别",
                      h("input", { type: "file", accept: "image/*", style: { display: "none" }, onChange: decodeImageFile })
                    )
                  : null,
                !confirmReset
                  ? h("button", { className: "daw-s-btn", disabled: busy, onClick: () => setConfirmReset(true) }, Ico.refresh(13), "重置密钥")
                  : h("div", { className: "daw-s-row" },
                      h("button", {
                        className: "daw-s-btn dng",
                        disabled: busy,
                        onClick: async () => {
                          setConfirmReset(false);
                          const r = await api("reset-room", {});
                          if (r && r.ok) { setSnap(r); showTip("已生成全新加密房间与二维码，旧绑定已失效"); }
                        },
                      }, "确认重置"),
                      h("button", { className: "daw-s-btn", onClick: () => setConfirmReset(false) }, "取消")
                    )
              ),
              h("div", { className: "daw-s-row" },
                h("input", {
                  className: "daw-s-input",
                  value: bindInput,
                  placeholder: "粘贴另一台设备的绑定口令 (dsh-aw://v1?...)",
                  onChange: (e) => setBindInput(e.target.value),
                  onKeyDown: (e) => { if (e.key === "Enter" && !busy) doBind(bindInput); },
                }),
                h("button", { className: "daw-s-btn pri", disabled: busy, onClick: () => doBind(bindInput) }, "绑定")
              )
            )
          )
        ),

        // 3. 已绑定设备与快速遥控测试
        h("div", { className: "daw-s-card" },
          h("div", { className: "daw-s-ctitle" },
            h("span", { className: "daw-s-h" }, Ico.activity(14), `已绑定设备 (${peers.length})`),
            h("span", { className: "daw-s-sub" }, "双端在线即自动重连")
          ),
          peers.length === 0
            ? h("div", { className: "daw-s-sub" }, "暂无已绑定设备。扫码配对后可在此管理连接，或在右侧边栏「dsh anywhere」互传文件与对话。")
            : peers.map((p) => {
                const rtt = pingMap[p.deviceId];
                const askingDel = confirmUnbind === p.deviceId;
                return h("div", { key: p.deviceId, className: "daw-s-peer" },
                  h("div", { style: { display: "flex", flexDirection: "column", gap: 3, minWidth: 0 } },
                    h("div", { className: "daw-s-row" },
                      h("span", { style: { width: 7, height: 7, borderRadius: "50%", background: p.online ? "#10B981" : "#6B7280", display: "inline-block" } }),
                      p.role === "phone" ? Ico.phone(13) : Ico.laptop(13),
                      h("span", { style: { fontWeight: 600 } }, p.name),
                      p.isDefault ? h("span", { className: "daw-s-pill", style: { borderColor: "rgba(37,99,235,.4)", color: "#3B82F6" } }, "默认") : null,
                      rtt ? h("span", { className: "daw-s-pill" }, rtt) : null
                    ),
                    h("div", { className: "daw-s-sub", style: { fontSize: 11 } },
                      `${p.role === "phone" ? "手机" : "电脑"} · ${p.platform || "unknown"} · 可说「用${p.role === "phone" ? "手机" : "电脑"}」或「用${p.name}」`)
                  ),
                  h("div", { className: "daw-s-row" },
                    h("button", { className: "daw-s-btn", title: "双栏文件互传", onClick: () => openDualFileManager(p.deviceId) }, Ico.folder(12), "文件"),
                    h("button", { className: "daw-s-btn", title: "双栏对话互传", onClick: () => openDualSessionManager(p.deviceId) }, Ico.chat(12), "对话"),
                    h("button", {
                      className: "daw-s-btn",
                      onClick: () => saveConfig(
                        { defaultTarget: p.isDefault ? "" : p.deviceId },
                        p.isDefault ? "已取消默认遥控目标" : `已将「${p.name}」设为默认遥控目标`
                      ),
                    }, Ico.star(12), p.isDefault ? "取消默认" : "默认"),
                    h("button", { className: "daw-s-btn", onClick: () => doPing(p) }, "Ping"),
                    !askingDel
                      ? h("button", { className: "daw-s-btn", title: "移除设备", onClick: () => setConfirmUnbind(p.deviceId) }, Ico.trash(12))
                      : h("button", {
                          className: "daw-s-btn dng",
                          onClick: async () => {
                            setConfirmUnbind("");
                            const r = await api("unbind", { deviceId: p.deviceId });
                            if (r && r.ok) { setSnap(r); showTip(`已移除「${p.name}」`); }
                          },
                        }, "确认移除")
                  )
                );
              }),
          peers.length > 0
            ? h("div", { className: "daw-s-row", style: { marginTop: 2 } },
                h("select", {
                  className: "daw-s-input",
                  style: { flex: "0 0 auto", maxWidth: 140, minWidth: 100 },
                  value: testTarget,
                  onChange: (e) => setTestTarget(e.target.value),
                },
                  h("option", { value: "" }, "默认目标"),
                  peers.map((p) => h("option", { key: p.deviceId, value: p.deviceId }, p.name))
                ),
                h("input", {
                  className: "daw-s-input",
                  value: testTask,
                  placeholder: "发送测试指令（如：查看当前目录和系统时间）",
                  onChange: (e) => setTestTask(e.target.value),
                  onKeyDown: (e) => { if (e.key === "Enter" && !busy) doTestAsk(); },
                }),
                h("button", { className: "daw-s-btn pri", disabled: busy || !testTask.trim(), onClick: doTestAsk }, Ico.send(12), "测试")
              )
            : null
        ),

        // 4. 最近执行记录（有进行中任务自动可见，历史默认折叠保持页面精简）
        h("div", { className: "daw-s-card" },
          h("div", {
            className: "daw-s-ctitle",
            style: { cursor: "pointer" },
            onClick: () => setShowHistory(!showHistory),
          },
            h("span", { className: "daw-s-h" }, Ico.transfer(14), `执行记录 (${recentTasks.length})`),
            h("span", { className: "daw-s-row", style: { fontSize: 12, opacity: 0.65 } },
              showHistory ? "收起" : "展开",
              showHistory ? Ico.chevUp(13) : Ico.chevDown(13)
            )
          ),
          activeOutbound.map((a, idx) =>
            h("div", { key: "out_" + idx, className: "daw-s-toast" },
              `等待「${a.targetName}」执行：${a.task}`
              + (a.lastProgress?.toolCount ? `（工具 ${a.lastProgress.toolCount} 次）` : "")
              + (a.lastProgress?.textPreview ? `\n${a.lastProgress.textPreview}` : "")
            )
          ),
          activeInbound.map((a, idx) =>
            h("div", { key: "in_" + idx, className: "daw-s-toast" }, `正在为「${a.fromName}」执行：${a.task}`)
          ),
          showHistory
            ? (recentTasks.length === 0
                ? h("div", { className: "daw-s-sub" }, "暂无远程执行记录。")
                : h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
                    h("div", { className: "daw-s-ctitle" },
                      h("span", { className: "daw-s-sub" }, "仅展示最近 10 条双向遥控反馈"),
                      h("button", {
                        className: "daw-s-btn",
                        onClick: async () => {
                          const r = await api("clear-history", {});
                          if (r && r.ok) { setSnap(r); showTip("已清空历史记录"); }
                        },
                      }, Ico.trash(12), "清空")
                    ),
                    recentTasks.slice(0, 10).map((t, idx) => {
                      const open = expandedTask === idx;
                      const bodyText = t.ok ? (t.output || "（对端已完成执行，无文本输出）") : (t.error || "执行失败");
                      const timeStr = t.at ? new Date(t.at).toLocaleTimeString() : "";
                      return h("div", {
                        key: (t.reqId || t.at || "") + "_" + idx,
                        className: "daw-s-peer",
                        style: { flexDirection: "column", alignItems: "stretch", gap: 6 },
                      },
                        h("div", {
                          className: "daw-s-ctitle",
                          style: { cursor: "pointer" },
                          onClick: () => setExpandedTask(open ? -1 : idx),
                        },
                          h("div", { className: "daw-s-row", style: { flex: 1, minWidth: 0 } },
                            h("span", {
                              className: "daw-s-pill",
                              style: { color: t.ok ? "#10B981" : "#EF4444", borderColor: t.ok ? "rgba(16,185,129,.35)" : "rgba(239,68,68,.35)" },
                            }, t.dir === "out" ? `→ ${t.peerName}` : `← ${t.peerName}`),
                            h("span", { style: { fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, t.task || "远程任务")
                          ),
                          h("span", { style: { fontSize: 11, opacity: 0.6, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 4 } },
                            `${((t.ms || 0) / 1000).toFixed(1)}s · ${timeStr}`,
                            open ? Ico.chevUp(12) : Ico.chevDown(12)
                          )
                        ),
                        open
                          ? h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
                              h("pre", { className: "daw-s-pre" }, bodyText),
                              h("div", { className: "daw-s-row" },
                                h("button", {
                                  className: "daw-s-btn",
                                  onClick: async () => {
                                    try {
                                      await navigator.clipboard.writeText(bodyText);
                                      showTip("已复制该条执行反馈");
                                    } catch {
                                      showTip("复制失败，请手动选中", true);
                                    }
                                  },
                                }, Ico.copy(12), "复制反馈")
                              )
                            )
                          : null
                      );
                    })
                  )
              )
            : null
        ),

        // 5. 高级：中继通道设置（默认折叠）
        h("div", { className: "daw-s-card" },
          h("div", {
            className: "daw-s-ctitle",
            style: { cursor: "pointer" },
            onClick: () => setShowAdv(!showAdv),
          },
            h("span", { className: "daw-s-h" }, Ico.server(14), "中继通道（高级）"),
            h("span", { className: "daw-s-row", style: { fontSize: 12, opacity: 0.65 } },
              relay.mode || "mqtt-wss",
              showAdv ? Ico.chevUp(13) : Ico.chevDown(13)
            )
          ),
          showAdv
            ? h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
                h("div", { className: "daw-s-sub" },
                  "默认通过公共 MQTT-WSS 中继透传 AES-256-GCM 密文；也可部署自建 Node / Cloudflare Worker 中继并填写 wss:// 地址。"),
                h("div", { className: "daw-s-row" },
                  h("input", {
                    className: "daw-s-input",
                    value: relayInput,
                    placeholder: relay.defaultUrl || "wss://broker.emqx.io:8084/mqtt",
                    onChange: (e) => { relayDirty.current = true; setRelayInput(e.target.value); },
                  }),
                  h("button", {
                    className: "daw-s-btn",
                    disabled: busy,
                    onClick: async () => {
                      showTip("正在测速中继…");
                      const r = await api("test-relay", { relayUrl: relayInput.trim() || relay.defaultUrl });
                      showTip(r && r.ok ? `中继连通正常（${r.mode}，${r.ms} ms）` : `中继不可达：${r?.error || "失败"}`, !(r && r.ok));
                    },
                  }, "测速"),
                  h("button", {
                    className: "daw-s-btn pri",
                    disabled: busy,
                    onClick: () => {
                      relayDirty.current = false;
                      saveConfig({ relayUrl: relayInput.trim() || relay.defaultUrl }, "已切换中继并重连（请确保另一端同步配对）");
                    },
                  }, "保存"),
                  h("button", {
                    className: "daw-s-btn",
                    disabled: busy,
                    onClick: () => {
                      relayDirty.current = false;
                      setRelayInput(relay.defaultUrl || "");
                      saveConfig({ relayUrl: relay.defaultUrl || "" }, "已恢复默认公共加密中继");
                    },
                  }, "恢复默认")
                )
              )
            : null
        ),

        // 底部原创归属与指纹标识
        h("div", { className: "daw-s-origin" },
          h("span", null, `dsh-anywhere v${origin.version || CLIENT_VER} · by ${origin.author || "Tongyu3"}`),
          h("span", { style: { fontFamily: "ui-monospace,SFMono-Regular,Consolas,monospace" } },
            `github.com/Tongyu3/dsh-anywhere${origin.fingerprint ? " · #" + String(origin.fingerprint).slice(0, 8) : ""}`)
        )
      );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 极简双栏跨设备文件 & 对话互传（右侧栏入口：dsh anywhere）
    // ═══════════════════════════════════════════════════════════════════════
    const modalListeners = new Set();
    const sessionModalListeners = new Set();
    function openDualFileManager(peerId) {
      sessionModalListeners.forEach((fn) => { try { fn({ open: false, peerId: "" }); } catch {} });
      modalListeners.forEach((fn) => {
        try { fn({ open: true, peerId: peerId || "" }); } catch {}
      });
    }
    function openDualSessionManager(peerId) {
      modalListeners.forEach((fn) => { try { fn({ open: false, peerId: "" }); } catch {} });
      sessionModalListeners.forEach((fn) => {
        try { fn({ open: true, peerId: peerId || "" }); } catch {}
      });
    }
    try {
      window.__dshAnywhereOpenFiles = openDualFileManager;
      window.__dshAnywhereOpenSessions = openDualSessionManager;
    } catch {}

    const FM_CSS = `
html[data-daw-modal="1"] #dsh-rail-btn,html[data-daw-modal="1"] #dsh-page-back-btn{display:none!important;opacity:0!important;pointer-events:none!important}
.daw-overlay{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box}
.daw-modal{width:100%;max-width:1180px;height:100%;max-height:92vh;background:var(--bg,#121316);color:var(--fg,#eceef2);border:1px solid rgba(128,128,128,.2);border-radius:14px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.42);font-family:inherit}
@media (prefers-color-scheme: light){.daw-modal{background:var(--bg,#ffffff);color:var(--fg,#18191c)}}
.daw-embed{width:100%;height:calc(100vh - 150px);min-height:460px;border:1px solid rgba(128,128,128,.2);border-radius:12px;display:flex;flex-direction:column;overflow:hidden;background:var(--bg,transparent)}
.daw-sidebar{width:100%;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;background:transparent}
.daw-top{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 10px;border-bottom:1px solid rgba(128,128,128,.16);background:rgba(128,128,128,.03);flex:0 0 auto}
.daw-seg{display:inline-flex;align-items:center;padding:2px;border-radius:8px;background:rgba(128,128,128,.12)}
.daw-seg-btn{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:6px;border:none;background:transparent;color:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;opacity:.68;transition:all .12s}
.daw-seg-btn.on{background:rgba(128,128,128,.24);opacity:1;font-weight:600}
.daw-optbar{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 10px;border-bottom:1px solid rgba(128,128,128,.14);background:rgba(128,128,128,.04);font-size:11.5px;flex-wrap:wrap}
.daw-panes{flex:1;display:flex;min-height:0;overflow:hidden}
.daw-pane{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden}
.daw-pane + .daw-pane{border-left:1px solid rgba(128,128,128,.16)}
.daw-phead{padding:6px 8px;border-bottom:1px solid rgba(128,128,128,.14);display:flex;flex-direction:column;gap:5px}
.daw-prow{display:flex;align-items:center;gap:4px;min-width:0}
.daw-select{flex:1;min-width:0;padding:4px 6px;border-radius:7px;border:1px solid rgba(128,128,128,.22);background:rgba(128,128,128,.06);color:inherit;font-size:12px;font-weight:500;outline:none}
.daw-roots{display:flex;gap:4px;overflow-x:auto;padding:2px 0;scrollbar-width:none}
.daw-roots::-webkit-scrollbar{display:none}
.daw-chip{flex:0 0 auto;font-size:11px;padding:3px 8px;border-radius:6px;border:1px solid rgba(128,128,128,.22);background:transparent;color:inherit;cursor:pointer;white-space:nowrap;opacity:.82}
.daw-chip.act{background:rgba(128,128,128,.22);border-color:rgba(128,128,128,.45);opacity:1;font-weight:600}
.daw-input{flex:1;min-width:0;padding:4px 7px;border-radius:6px;border:1px solid rgba(128,128,128,.2);background:rgba(128,128,128,.06);color:inherit;font-size:11.5px;outline:none}
.daw-input.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}
.daw-list{flex:1;overflow-y:auto;padding:4px;display:flex;flex-direction:column;gap:1px;min-height:0}
.daw-item{display:flex;align-items:center;gap:6px;padding:6px 6px;border-radius:7px;cursor:pointer;user-select:none;transition:background .1s}
.daw-item:hover{background:rgba(128,128,128,.08)}
.daw-item.sel{background:rgba(59,130,246,.14)}
.daw-item.sel-r{background:rgba(16,185,129,.14)}
.daw-name{font-size:12.5px;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.daw-meta{font-size:10.5px;opacity:.52;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.daw-ibtn{display:inline-flex;align-items:center;justify-content:center;gap:3px;padding:4px 6px;border-radius:6px;border:1px solid transparent;background:transparent;color:inherit;font-size:11.5px;cursor:pointer;white-space:nowrap;flex:0 0 auto;opacity:.8}
.daw-ibtn:hover{background:rgba(128,128,128,.12);opacity:1}
.daw-ibtn.bdr{border-color:rgba(128,128,128,.22)}
.daw-ibtn.on{background:rgba(128,128,128,.2);opacity:1;font-weight:600}
.daw-ibtn.pri{background:#2563EB;border-color:#2563EB;color:#fff;opacity:1;font-weight:500}
.daw-ibtn.grn{background:#059669;border-color:#059669;color:#fff;opacity:1;font-weight:500}
.daw-ibtn.dng{color:#EF4444;border-color:rgba(239,68,68,.38);opacity:1}
.daw-ibtn:disabled{opacity:.32;cursor:not-allowed}
.daw-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:0 0 auto}
.daw-foot{border-top:1px solid rgba(128,128,128,.16);padding:7px 10px;display:flex;flex-direction:column;gap:6px;background:rgba(128,128,128,.03);flex:0 0 auto}
.daw-xfer{border:1px solid rgba(128,128,128,.18);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:4px;font-size:11px;background:rgba(128,128,128,.04)}
.daw-prog-bg{height:4px;border-radius:99px;background:rgba(128,128,128,.2);overflow:hidden}
.daw-prog-fg{height:100%;border-radius:99px;transition:width .25s ease}
.daw-tip{padding:5px 10px;font-size:11.5px;background:rgba(128,128,128,.08);border-bottom:1px solid rgba(128,128,128,.16);display:flex;justify-content:space-between;align-items:center;gap:8px;flex:0 0 auto}
.daw-grp{display:flex;align-items:center;justify-content:space-between;gap:5px;padding:4px 6px;border-radius:6px;background:rgba(128,128,128,.08);font-size:11.5px;font-weight:600;margin:4px 0 2px;cursor:pointer}
@media (max-width: 700px){
  .daw-overlay{padding:0}
  .daw-modal{max-height:100vh;border-radius:0;border:none}
  .daw-top{padding:6px 8px}
  .daw-phead{padding:5px 6px}
  .daw-item{padding:5px 4px;gap:5px}
  .daw-name{font-size:12px}
  .daw-meta{font-size:10px}
  .daw-ibtn{padding:3px 5px;font-size:11px}
}
`;

    function useHideWhale(active) {
      react.useEffect(() => {
        if (!active) return;
        const hide = () => {
          try { document.documentElement.setAttribute("data-daw-modal", "1"); } catch {}
          try {
            const b1 = document.getElementById("dsh-rail-btn");
            if (b1) b1.style.setProperty("display", "none", "important");
            const b2 = document.getElementById("dsh-page-back-btn");
            if (b2) b2.style.setProperty("display", "none", "important");
          } catch {}
        };
        hide();
        const tm = setInterval(hide, 350);
        return () => {
          clearInterval(tm);
          try { document.documentElement.removeAttribute("data-daw-modal"); } catch {}
          try {
            const b1 = document.getElementById("dsh-rail-btn");
            if (b1) b1.style.removeProperty("display");
            const b2 = document.getElementById("dsh-page-back-btn");
            if (b2) b2.style.removeProperty("display");
          } catch {}
        };
      }, [active]);
    }

    function fmtBytes(n) {
      const v = Number(n) || 0;
      if (v < 1024) return v + " B";
      if (v < 1048576) return (v / 1024).toFixed(1) + " KB";
      if (v < 1073741824) return (v / 1048576).toFixed(1) + " MB";
      return (v / 1073741824).toFixed(2) + " GB";
    }

    function fmtSpeed(bps) {
      const v = Number(bps) || 0;
      if (v <= 0) return "";
      if (v < 1024) return v + " B/s";
      if (v < 1048576) return (v / 1024).toFixed(0) + " KB/s";
      return (v / 1048576).toFixed(2) + " MB/s";
    }

    function fmtTimeShort(ms) {
      if (!ms) return "";
      try {
        const d = new Date(ms);
        const pad = (x) => String(x).padStart(2, "0");
        return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } catch {
        return "";
      }
    }

    function renderFileIcon(item) {
      if (item.isDir) return h("span", { style: { color: "#eab308", opacity: 0.9 } }, Ico.folder(14));
      const m = String(item.mime || "");
      const name = String(item.name || "").toLowerCase();
      if (m.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/.test(name)) {
        return h("span", { style: { opacity: 0.72 } }, Ico.image(14));
      }
      return h("span", { style: { opacity: 0.58 } }, Ico.file(14));
    }

    function DualPaneFileManager({ initialPeerId, isModal, inSidebar, onClose, onSwitchTab }) {
      const [snap, setSnap] = react.useState(null);
      const [viewMode, setViewMode] = react.useState("dual");
      const [conflict, setConflict] = react.useState("rename");
      const [showOpts, setShowOpts] = react.useState(false);
      const [tip, setTip] = react.useState("");

      const [lRoots, setLRoots] = react.useState([]);
      const [lCwd, setLCwd] = react.useState("");
      const [lPathIn, setLPathIn] = react.useState("");
      const [lParent, setLParent] = react.useState("");
      const [lItems, setLItems] = react.useState([]);
      const [lLoading, setLLoading] = react.useState(false);
      const [lErr, setLErr] = react.useState("");
      const [lSel, setLSel] = react.useState(() => new Set());
      const [lFilter, setLFilter] = react.useState("");
      const [lSearchMode, setLSearchMode] = react.useState(false);
      const [lPrompt, setLPrompt] = react.useState(null);
      const [lShowRoots, setLShowRoots] = react.useState(false);

      const [peerId, setPeerId] = react.useState(initialPeerId || "");
      const [rRoots, setRRoots] = react.useState([]);
      const [rCwd, setRCwd] = react.useState("");
      const [rPathIn, setRPathIn] = react.useState("");
      const [rParent, setRParent] = react.useState("");
      const [rItems, setRItems] = react.useState([]);
      const [rLoading, setRLoading] = react.useState(false);
      const [rErr, setRErr] = react.useState("");
      const [rSel, setRSel] = react.useState(() => new Set());
      const [rFilter, setRFilter] = react.useState("");
      const [rSearchMode, setRSearchMode] = react.useState(false);
      const [rPrompt, setRPrompt] = react.useState(null);
      const [rShowRoots, setRShowRoots] = react.useState(false);

      const [preview, setPreview] = react.useState(null);
      const [transfers, setTransfers] = react.useState([]);
      const [showXfers, setShowXfers] = react.useState(false);
      const prevRunningRef = react.useRef(new Set());
      const latestDirsRef = react.useRef({ lCwd: "", rCwd: "", peerId: "" });
      latestDirsRef.current = { lCwd, rCwd, peerId };

      const loadLocalDir = react.useCallback(async (dirPath) => {
        setLLoading(true);
        setLErr("");
        try {
          const r = await api("fs-local-list", { path: dirPath || "" });
          if (r && r.ok) {
            setLCwd(r.path || "");
            setLPathIn(r.path || "");
            setLParent(r.parent || "");
            setLItems(r.entries || r.items || []);
            setLSel(new Set());
          } else {
            setLErr(r?.error || "读取本机目录失败");
          }
        } catch (e) {
          setLErr(e?.message || String(e));
        } finally {
          setLLoading(false);
        }
      }, []);

      const loadRemoteDir = react.useCallback(async (pid, dirPath) => {
        if (!pid) return;
        setRLoading(true);
        setRErr("");
        try {
          const r = await api("fs-list", { target: pid, path: dirPath || "" });
          if (r && r.ok) {
            setRCwd(r.path || "");
            setRPathIn(r.path || "");
            setRParent(r.parent || "");
            setRItems(r.entries || r.items || []);
            setRSel(new Set());
          } else {
            setRErr(r?.error || "读取远端目录失败");
          }
        } catch (e) {
          setRErr(e?.message || String(e));
        } finally {
          setRLoading(false);
        }
      }, []);

      const switchPeer = react.useCallback(async (pid) => {
        setPeerId(pid);
        writeSavedPeer(pid);
        setRRoots([]);
        setRItems([]);
        setRCwd("");
        setRPathIn("");
        setRParent("");
        setRSel(new Set());
        setRErr("");
        if (!pid) return;
        setRLoading(true);
        try {
          const rr = await api("fs-roots", { target: pid });
          if (rr && rr.ok) {
            setRRoots(rr.roots || []);
            const first = rr.defaultPath || (rr.roots && rr.roots[0] ? rr.roots[0].path : "");
            await loadRemoteDir(pid, first);
          } else {
            setRErr(rr?.error || "无法连接目标设备");
            setRLoading(false);
          }
        } catch (e) {
          setRErr(e?.message || String(e));
          setRLoading(false);
        }
      }, [loadRemoteDir]);

      const initAll = react.useCallback(async (preferPeer) => {
        const [st, lr, xf] = await Promise.all([api("state"), api("fs-local-roots"), api("fs-transfers")]);
        if (st && st.ok) setSnap(st);
        if (xf && xf.ok) setTransfers(xf.transfers || []);
        if (lr && lr.ok) {
          setLRoots(lr.roots || []);
          const firstLocal = lr.defaultPath || (lr.roots && lr.roots[0] ? lr.roots[0].path : "");
          if (firstLocal) loadLocalDir(firstLocal);
        }
        const peers = (st && st.peers) || [];
        if (peers.length) {
          const want = preferPeer || readSavedPeer();
          const picked = (want && peers.find((p) => p.deviceId === want))
            || peers.find((p) => p.isDefault && p.online)
            || peers.find((p) => p.online)
            || peers[0];
          if (picked) switchPeer(picked.deviceId);
        }
      }, [loadLocalDir, switchPeer]);

      react.useEffect(() => { initAll(initialPeerId || ""); }, [initialPeerId, initAll]);

      const hasRunning = transfers.some((t) => t.status === "running");
      react.useEffect(() => {
        if (!hasRunning) return;
        const tm = setInterval(async () => {
          const r = await api("fs-transfers");
          if (!r || !r.ok) return;
          const next = r.transfers || [];
          setTransfers(next);
          const nowRunning = new Set(next.filter((t) => t.status === "running").map((t) => t.id));
          let refreshLeft = false, refreshRight = false;
          for (const oldId of prevRunningRef.current) {
            if (!nowRunning.has(oldId)) {
              const fin = next.find((t) => t.id === oldId);
              if (fin && fin.status === "done") {
                if (fin.direction === "push") refreshRight = true;
                else refreshLeft = true;
              }
            }
          }
          prevRunningRef.current = nowRunning;
          const cur = latestDirsRef.current;
          if (refreshLeft && cur.lCwd) loadLocalDir(cur.lCwd);
          if (refreshRight && cur.peerId && cur.rCwd) loadRemoteDir(cur.peerId, cur.rCwd);
        }, 450);
        return () => clearInterval(tm);
      }, [hasRunning, loadLocalDir, loadRemoteDir]);

      async function pushPaths(paths) {
        const list = Array.isArray(paths) ? paths : Array.from(lSel);
        if (!list.length || !peerId || !rCwd) return;
        const r = await api("fs-transfer-push", { target: peerId, localPaths: list, remoteDestDir: rCwd, conflict });
        if (r && r.ok) {
          const next = r.transfers || [];
          setTransfers(next);
          prevRunningRef.current = new Set(next.filter((t) => t.status === "running").map((t) => t.id));
          setShowXfers(true);
          setLSel(new Set());
          setTip(`正在发送 ${r.totalFiles || list.length} 项 (${fmtBytes(r.totalBytes || 0)})`);
        } else {
          setTip("发送失败：" + (r?.error || "未知错误"));
        }
      }

      async function pullPaths(paths) {
        const list = Array.isArray(paths) ? paths : Array.from(rSel);
        if (!list.length || !peerId || !lCwd) return;
        const r = await api("fs-transfer-pull", { target: peerId, remotePaths: list, localDestDir: lCwd, conflict });
        if (r && r.ok) {
          const next = r.transfers || [];
          setTransfers(next);
          prevRunningRef.current = new Set(next.filter((t) => t.status === "running").map((t) => t.id));
          setShowXfers(true);
          setRSel(new Set());
          setTip(`正在拉取 ${list.length} 项到本机`);
        } else {
          setTip("拉取失败：" + (r?.error || "未知错误"));
        }
      }

      async function openPreview(side, item) {
        const r = side === "left"
          ? await api("fs-local-read", { path: item.path, download: false })
          : await api("fs-read", { target: peerId, path: item.path, download: false });
        if (r && r.ok && r.file) { setPreview({ side, file: r.file }); setTip(""); }
        else setTip("预览失败：" + (r?.error || "无法读取"));
      }

      async function submitPrompt(side) {
        const pr = side === "left" ? lPrompt : rPrompt;
        const setPr = side === "left" ? setLPrompt : setRPrompt;
        if (!pr) return;
        let r;
        if (pr.kind === "mkdir") {
          const name = String(pr.value || "").trim();
          if (!name) return;
          r = side === "left"
            ? await api("fs-local-mkdir", { parentDir: lCwd, name })
            : await api("fs-mkdir", { target: peerId, parentDir: rCwd, name });
        } else if (pr.kind === "rename") {
          const newName = String(pr.value || "").trim();
          if (!newName) return;
          r = side === "left"
            ? await api("fs-local-rename", { path: pr.target.path, newName })
            : await api("fs-rename", { target: peerId, path: pr.target.path, newName });
        } else if (pr.kind === "delete") {
          r = side === "left"
            ? await api("fs-local-delete", { paths: pr.paths || [] })
            : await api("fs-delete", { target: peerId, paths: pr.paths || [] });
        }
        setPr(null);
        if (r && r.ok) {
          if (side === "left") loadLocalDir(lCwd);
          else loadRemoteDir(peerId, rCwd);
        } else {
          setTip("操作失败：" + (r?.error || "未知错误"));
        }
      }

      function renderPane(side) {
        const isLeft = side === "left";
        const roots = isLeft ? lRoots : rRoots;
        const cwd = isLeft ? lCwd : rCwd;
        const pathIn = isLeft ? lPathIn : rPathIn;
        const setPathIn = isLeft ? setLPathIn : setRPathIn;
        const parent = isLeft ? lParent : rParent;
        const items = isLeft ? lItems : rItems;
        const loading = isLeft ? lLoading : rLoading;
        const err = isLeft ? lErr : rErr;
        const sel = isLeft ? lSel : rSel;
        const setSel = isLeft ? setLSel : setRSel;
        const filter = isLeft ? lFilter : rFilter;
        const setFilter = isLeft ? setLFilter : setRFilter;
        const searchMode = isLeft ? lSearchMode : rSearchMode;
        const setSearchMode = isLeft ? setLSearchMode : setRSearchMode;
        const prompt = isLeft ? lPrompt : rPrompt;
        const setPrompt = isLeft ? setLPrompt : setRPrompt;
        const showRoots = isLeft ? lShowRoots : rShowRoots;
        const setShowRoots = isLeft ? setLShowRoots : setRShowRoots;

        const filtered = filter.trim()
          ? items.filter((it) => it.name.toLowerCase().includes(filter.trim().toLowerCase()))
          : items;
        const openDir = (p) => (isLeft ? loadLocalDir(p) : loadRemoteDir(peerId, p));
        const toggleOne = (p) => {
          const next = new Set(sel);
          if (next.has(p)) next.delete(p);
          else next.add(p);
          setSel(next);
        };
        const toggleAll = () => {
          if (sel.size > 0 && sel.size >= filtered.length) setSel(new Set());
          else setSel(new Set(filtered.map((it) => it.path)));
        };

        const self = snap?.self || {};
        const peers = snap?.peers || [];
        const curPeer = peers.find((p) => p.deviceId === peerId);

        return h("div", { className: "daw-pane" },
          h("div", { className: "daw-phead" },
            // 行 1：设备标识 / 切换器 + 根目录折叠按钮 + 刷新
            isLeft
              ? h("div", { className: "daw-prow" },
                  h("span", { style: { fontWeight: 600, fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                    self.name || "本机"),
                  roots.length > 0
                    ? h("button", { className: "daw-ibtn bdr" + (showRoots ? " on" : ""), onClick: () => setShowRoots(!showRoots) },
                        "根目录", showRoots ? Ico.chevUp(11) : Ico.chevDown(11))
                    : null,
                  h("button", { className: "daw-ibtn", title: "新建文件夹", disabled: loading || !cwd, onClick: () => setPrompt({ kind: "mkdir", value: "" }) }, Ico.plus(13))
                )
              : h("div", { className: "daw-prow" },
                  h("span", { className: "daw-dot", style: { background: curPeer?.online ? "#10B981" : "#6B7280" } }),
                  h("select", { className: "daw-select", value: peerId, onChange: (e) => switchPeer(e.target.value) },
                    peers.length === 0
                      ? h("option", { value: "" }, "未绑定设备")
                      : peers.map((p) => h("option", { key: p.deviceId, value: p.deviceId }, p.name))
                  ),
                  roots.length > 0
                    ? h("button", { className: "daw-ibtn bdr" + (showRoots ? " on" : ""), onClick: () => setShowRoots(!showRoots) },
                        "根", showRoots ? Ico.chevUp(11) : Ico.chevDown(11))
                    : null,
                  h("button", { className: "daw-ibtn", title: "新建文件夹", disabled: loading || !cwd, onClick: () => setPrompt({ kind: "mkdir", value: "" }) }, Ico.plus(13))
                ),

            // 根目录快捷条（默认收起）
            showRoots && roots.length > 0
              ? h("div", { className: "daw-roots" },
                  roots.map((rt) => {
                    const active = cwd && cwd.toLowerCase() === rt.path.toLowerCase();
                    return h("button", {
                      key: rt.path,
                      className: "daw-chip" + (active ? " act" : ""),
                      title: rt.path,
                      onClick: () => { openDir(rt.path); setShowRoots(false); },
                    }, rt.label);
                  })
                )
              : null,

            // 行 2：返回上级 + 路径/筛选一体框 + 搜/刷/全选
            h("div", { className: "daw-prow" },
              h("button", { className: "daw-ibtn", title: "返回上级", disabled: loading || !parent, onClick: () => parent && openDir(parent) }, Ico.up(13)),
              searchMode
                ? h("input", {
                    className: "daw-input",
                    autoFocus: true,
                    value: filter,
                    placeholder: "筛选当前目录…",
                    onChange: (e) => setFilter(e.target.value),
                    onKeyDown: (e) => { if (e.key === "Escape") { setFilter(""); setSearchMode(false); } },
                  })
                : h("input", {
                    className: "daw-input mono",
                    value: pathIn,
                    placeholder: "路径",
                    onChange: (e) => setPathIn(e.target.value),
                    onKeyDown: (e) => { if (e.key === "Enter" && pathIn.trim()) openDir(pathIn.trim()); },
                  }),
              h("button", {
                className: "daw-ibtn" + (searchMode || filter ? " on" : ""),
                title: "筛选文件名",
                onClick: () => { if (searchMode) { setFilter(""); setSearchMode(false); } else setSearchMode(true); },
              }, Ico.search(13)),
              h("button", {
                className: "daw-ibtn",
                title: "刷新",
                disabled: loading || (!isLeft && !peerId),
                onClick: () => openDir(cwd),
              }, Ico.refresh(13)),
              h("button", {
                className: "daw-ibtn",
                disabled: loading || !filtered.length,
                onClick: toggleAll,
              }, sel.size > 0 && sel.size >= filtered.length ? "取消" : "全选")
            ),

            // 内联操作条
            prompt
              ? h("div", { className: "daw-prow", style: { padding: "4px 6px", borderRadius: 6, background: "rgba(128,128,128,.1)" } },
                  prompt.kind === "delete"
                    ? h("span", { style: { flex: 1, fontSize: 11.5 } }, `删除选中的 ${prompt.paths.length} 项？`)
                    : h("input", {
                        className: "daw-input",
                        autoFocus: true,
                        value: prompt.value,
                        placeholder: prompt.kind === "mkdir" ? "新文件夹名" : "新名称",
                        onChange: (e) => setPrompt({ ...prompt, value: e.target.value }),
                        onKeyDown: (e) => { if (e.key === "Enter") submitPrompt(side); if (e.key === "Escape") setPrompt(null); },
                      }),
                  h("button", { className: "daw-ibtn " + (prompt.kind === "delete" ? "dng" : "pri"), onClick: () => submitPrompt(side) }, "确定"),
                  h("button", { className: "daw-ibtn", onClick: () => setPrompt(null) }, "取消")
                )
              : null
          ),

          h("div", { className: "daw-list" },
            err
              ? h("div", { style: { padding: 14, fontSize: 12, color: "#EF4444", wordBreak: "break-word" } }, err)
              : (!isLeft && !peerId)
                ? h("div", { style: { padding: 16, fontSize: 12, opacity: 0.6, lineHeight: 1.6 } },
                    "请先在「设置 → Anywhere」扫码绑定设备。")
                : loading && filtered.length === 0
                  ? h("div", { style: { padding: 16, fontSize: 12, opacity: 0.55 } }, "加载中…")
                  : filtered.length === 0
                    ? h("div", { style: { padding: 16, fontSize: 12, opacity: 0.5 } }, "空目录")
                    : filtered.map((it) => {
                        const checked = sel.has(it.path);
                        return h("div", {
                          key: it.path,
                          className: "daw-item" + (checked ? (isLeft ? " sel" : " sel-r") : ""),
                          onClick: () => (it.isDir ? openDir(it.path) : toggleOne(it.path)),
                        },
                          h("input", {
                            type: "checkbox",
                            checked,
                            onClick: (e) => e.stopPropagation(),
                            onChange: () => toggleOne(it.path),
                            style: { margin: 0, cursor: "pointer", flex: "0 0 auto" },
                          }),
                          renderFileIcon(it),
                          h("div", { style: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column" } },
                            h("span", { className: "daw-name", title: it.name, style: { fontWeight: it.isDir ? 500 : 400 } }, it.name),
                            h("span", { className: "daw-meta" }, it.isDir ? "文件夹" : fmtBytes(it.size))
                          ),
                          h("button", {
                            className: "daw-ibtn",
                            title: isLeft ? "发送到右侧" : "拉取到本机",
                            disabled: isLeft ? (!peerId || !rCwd) : !lCwd,
                            onClick: (e) => {
                              e.stopPropagation();
                              if (isLeft) pushPaths([it.path]);
                              else pullPaths([it.path]);
                            },
                          }, isLeft ? Ico.right(13) : Ico.left(13))
                        );
                      })
          )
        );
      }

      const activeCount = transfers.filter((t) => t.status === "running").length;
      const selLeftItem = lSel.size === 1 ? lItems.find((i) => lSel.has(i.path)) : null;
      const selRightItem = rSel.size === 1 ? rItems.find((i) => rSel.has(i.path)) : null;

      return h("div", { className: isModal ? "daw-modal" : (inSidebar ? "daw-sidebar" : "daw-embed"), "data-daw-origin": "Tongyu3/dsh-anywhere" },
        h("style", null, FM_CSS),
        // 极简单行顶栏
        h("div", { className: "daw-top" },
          h("div", { className: "daw-seg" },
            h("button", { className: "daw-seg-btn on", type: "button" }, Ico.folder(13), "文件"),
            h("button", {
              className: "daw-seg-btn",
              type: "button",
              onClick: () => (onSwitchTab ? onSwitchTab("sessions") : openDualSessionManager(peerId)),
            }, Ico.chat(13), "对话")
          ),
          h("div", { style: { display: "flex", alignItems: "center", gap: 3 } },
            h("div", { className: "daw-seg" },
              h("button", { className: "daw-seg-btn" + (viewMode === "dual" ? " on" : ""), style: { padding: "3px 7px", fontSize: 11 }, onClick: () => setViewMode("dual") }, "双栏"),
              h("button", { className: "daw-seg-btn" + (viewMode === "left" ? " on" : ""), style: { padding: "3px 6px", fontSize: 11 }, onClick: () => setViewMode("left") }, "左"),
              h("button", { className: "daw-seg-btn" + (viewMode === "right" ? " on" : ""), style: { padding: "3px 6px", fontSize: 11 }, onClick: () => setViewMode("right") }, "右")
            ),
            h("button", {
              className: "daw-ibtn" + (showXfers || activeCount > 0 ? " on" : ""),
              title: "传输队列",
              onClick: () => setShowXfers(!showXfers),
            }, Ico.transfer(13), activeCount > 0 ? String(activeCount) : null),
            h("button", {
              className: "daw-ibtn" + (showOpts ? " on" : ""),
              title: "选项",
              onClick: () => setShowOpts(!showOpts),
            }, Ico.sliders(13)),
            !isModal
              ? h("button", { className: "daw-ibtn", title: "全屏", onClick: () => openDualFileManager(peerId) }, Ico.expand(13))
              : h("button", { className: "daw-ibtn", title: "关闭", onClick: onClose }, Ico.close(15))
          )
        ),

        // 折叠选项条（默认收起）
        showOpts
          ? h("div", { className: "daw-optbar" },
              h("span", { style: { opacity: 0.7 } }, "同名文件处理"),
              h("button", {
                className: "daw-ibtn bdr",
                onClick: () => setConflict(conflict === "rename" ? "overwrite" : "rename"),
              }, conflict === "rename" ? "自动改名" : "直接覆盖")
            )
          : null,

        tip
          ? h("div", { className: "daw-tip" },
              h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, tip),
              h("button", { className: "daw-ibtn", onClick: () => setTip("") }, Ico.close(12))
            )
          : null,

        preview
          ? h("div", { style: { padding: "8px 10px", borderBottom: "1px solid rgba(128,128,128,.2)", background: "rgba(128,128,128,.05)", maxHeight: 240, overflow: "auto", display: "flex", flexDirection: "column", gap: 6 } },
              h("div", { className: "daw-prow", style: { justifyContent: "space-between" } },
                h("span", { style: { fontWeight: 600, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                  `${preview.file.name} (${fmtBytes(preview.file.size)})`),
                h("button", { className: "daw-ibtn", onClick: () => setPreview(null) }, Ico.close(13))
              ),
              preview.file.isImage && preview.file.content
                ? h("img", { src: `data:${preview.file.mime || "image/png"};base64,${preview.file.content}`, alt: preview.file.name, style: { maxWidth: "100%", maxHeight: 170, objectFit: "contain", borderRadius: 6 } })
                : preview.file.isText
                  ? h("pre", { style: { margin: 0, padding: 8, borderRadius: 6, background: "rgba(128,128,128,.1)", fontSize: 11, whiteSpace: "pre-wrap", wordBreak: "break-word" } }, preview.file.content || "")
                  : h("div", { style: { fontSize: 11.5, opacity: 0.65 } }, "二进制文件不支持预览")
            )
          : null,

        h("div", { className: "daw-panes" },
          viewMode !== "right" ? renderPane("left") : null,
          viewMode !== "left" ? renderPane("right") : null
        ),

        h("div", { className: "daw-foot" },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 } },
            h("div", { style: { display: "flex", alignItems: "center", gap: 4 } },
              h("button", {
                className: "daw-ibtn pri",
                disabled: lSel.size === 0 || !peerId || !rCwd,
                onClick: () => pushPaths(),
              }, `发送${lSel.size ? ` (${lSel.size})` : ""}`, Ico.right(12)),
              selLeftItem && !selLeftItem.isDir
                ? h("button", { className: "daw-ibtn bdr", title: "预览", onClick: () => openPreview("left", selLeftItem) }, Ico.eye(13))
                : null,
              selLeftItem
                ? h("button", { className: "daw-ibtn bdr", title: "改名", onClick: () => setLPrompt({ kind: "rename", target: selLeftItem, value: selLeftItem.name }) }, Ico.edit(13))
                : null,
              lSel.size > 0
                ? h("button", { className: "daw-ibtn dng", title: "删除", onClick: () => setLPrompt({ kind: "delete", paths: Array.from(lSel) }) }, Ico.trash(13))
                : null
            ),
            h("div", { style: { display: "flex", alignItems: "center", gap: 4 } },
              rSel.size > 0
                ? h("button", { className: "daw-ibtn dng", title: "删除", onClick: () => setRPrompt({ kind: "delete", paths: Array.from(rSel) }) }, Ico.trash(13))
                : null,
              selRightItem
                ? h("button", { className: "daw-ibtn bdr", title: "改名", onClick: () => setRPrompt({ kind: "rename", target: selRightItem, value: selRightItem.name }) }, Ico.edit(13))
                : null,
              selRightItem && !selRightItem.isDir
                ? h("button", { className: "daw-ibtn bdr", title: "预览", onClick: () => openPreview("right", selRightItem) }, Ico.eye(13))
                : null,
              h("button", {
                className: "daw-ibtn grn",
                disabled: rSel.size === 0 || !peerId || !lCwd,
                onClick: () => pullPaths(),
              }, Ico.left(12), `拉取${rSel.size ? ` (${rSel.size})` : ""}`)
            )
          ),

          showXfers && transfers.length > 0
            ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 130, overflowY: "auto" } },
                h("div", { className: "daw-prow", style: { justifyContent: "space-between", fontSize: 11, opacity: 0.65 } },
                  h("span", null, "传输队列"),
                  h("button", { className: "daw-ibtn", onClick: async () => { const r = await api("fs-transfer-clear", {}); if (r && r.ok) setTransfers(r.transfers || []); } }, "清空")
                ),
                transfers.slice(0, 6).map((xf) => {
                  const pct = xf.totalBytes > 0 ? Math.min(100, Math.round((xf.doneBytes / xf.totalBytes) * 100)) : (xf.status === "done" ? 100 : 0);
                  const stColor = xf.status === "done" ? "#10B981" : xf.status === "running" ? "#3B82F6" : "#EF4444";
                  return h("div", { key: xf.id, className: "daw-xfer" },
                    h("div", { className: "daw-prow", style: { justifyContent: "space-between" } },
                      h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500 } }, xf.currentFile || xf.peerName),
                      h("div", { style: { display: "flex", alignItems: "center", gap: 5 } },
                        h("span", { style: { color: stColor } }, xf.status === "done" ? "完成" : xf.status === "running" ? `${pct}%` : (xf.error || "已取消")),
                        xf.status === "running"
                          ? h("button", { className: "daw-ibtn dng", onClick: async () => { const r = await api("fs-transfer-cancel", { xferId: xf.id }); if (r && r.ok) setTransfers(r.transfers || []); } }, "取消")
                          : null
                      )
                    ),
                    h("div", { className: "daw-prog-bg" }, h("div", { className: "daw-prog-fg", style: { width: pct + "%", background: stColor } })),
                    h("div", { className: "daw-prow", style: { justifyContent: "space-between", opacity: 0.6, fontSize: 10 } },
                      h("span", null, `${xf.doneFiles || 0}/${xf.totalFiles || 0} · ${fmtBytes(xf.doneBytes)}/${fmtBytes(xf.totalBytes)}`),
                      h("span", null, xf.status === "running" ? fmtSpeed(xf.speedBps) : "")
                    )
                  );
                })
              )
            : null
        )
      );
    }

    function DualPaneSessionManager({ initialPeerId, isModal, inSidebar, onClose, onSwitchTab }) {
      const [snap, setSnap] = react.useState(null);
      const [viewMode, setViewMode] = react.useState("dual");
      const [mergeExisting, setMergeExisting] = react.useState(false);
      const [showOpts, setShowOpts] = react.useState(false);
      const [tip, setTip] = react.useState("");

      const [lWorkspaces, setLWorkspaces] = react.useState([]);
      const [lLoading, setLLoading] = react.useState(false);
      const [lErr, setLErr] = react.useState("");
      const [lFilter, setLFilter] = react.useState("");
      const [lWsFilter, setLWsFilter] = react.useState("");
      const [lShowWs, setLShowWs] = react.useState(false);
      const [lSel, setLSel] = react.useState(() => new Map());

      const [peerId, setPeerId] = react.useState(initialPeerId || "");
      const [rWorkspaces, setRWorkspaces] = react.useState([]);
      const [rLoading, setRLoading] = react.useState(false);
      const [rErr, setRErr] = react.useState("");
      const [rFilter, setRFilter] = react.useState("");
      const [rWsFilter, setRWsFilter] = react.useState("");
      const [rShowWs, setRShowWs] = react.useState(false);
      const [rSel, setRSel] = react.useState(() => new Map());

      const [transfers, setTransfers] = react.useState([]);
      const [showXfers, setShowXfers] = react.useState(false);
      const prevRunningRef = react.useRef(new Set());
      const latestPeerRef = react.useRef("");
      latestPeerRef.current = peerId;

      const loadLocal = react.useCallback(async () => {
        setLLoading(true);
        setLErr("");
        try {
          const r = await api("sess-local-list");
          if (r && r.ok) {
            setLWorkspaces(r.workspaces || []);
            setLSel(new Map());
          } else {
            setLErr(r?.error || "读取本机对话失败");
          }
        } catch (e) {
          setLErr(e?.message || String(e));
        } finally {
          setLLoading(false);
        }
      }, []);

      const loadRemote = react.useCallback(async (pid) => {
        setPeerId(pid);
        writeSavedPeer(pid);
        setRWorkspaces([]);
        setRSel(new Map());
        setRErr("");
        setRWsFilter("");
        if (!pid) return;
        setRLoading(true);
        try {
          const r = await api("sess-remote-list", { target: pid });
          if (r && r.ok) setRWorkspaces(r.workspaces || []);
          else setRErr(r?.error || "获取对端对话失败");
        } catch (e) {
          setRErr(e?.message || String(e));
        } finally {
          setRLoading(false);
        }
      }, []);

      const initAll = react.useCallback(async (preferPeer) => {
        const [st, xf] = await Promise.all([api("state"), api("sess-transfers")]);
        if (st && st.ok) setSnap(st);
        if (xf && xf.ok) setTransfers(xf.transfers || []);
        loadLocal();
        const peers = (st && st.peers) || [];
        if (peers.length) {
          const want = preferPeer || readSavedPeer();
          const picked = (want && peers.find((p) => p.deviceId === want))
            || peers.find((p) => p.isDefault && p.online)
            || peers.find((p) => p.online)
            || peers[0];
          if (picked) loadRemote(picked.deviceId);
        }
      }, [loadLocal, loadRemote]);

      react.useEffect(() => { initAll(initialPeerId || ""); }, [initialPeerId, initAll]);

      const hasRunning = transfers.some((t) => t.status === "running");
      react.useEffect(() => {
        if (!hasRunning) return;
        const tm = setInterval(async () => {
          const r = await api("sess-transfers");
          if (!r || !r.ok) return;
          const next = r.transfers || [];
          setTransfers(next);
          const nowRunning = new Set(next.filter((t) => t.status === "running").map((t) => t.id));
          let donePull = null, donePush = null;
          for (const oldId of prevRunningRef.current) {
            if (!nowRunning.has(oldId)) {
              const fin = next.find((t) => t.id === oldId);
              if (fin && fin.status === "done") {
                if (fin.direction === "pull") donePull = fin;
                else donePush = fin;
              }
            }
          }
          prevRunningRef.current = nowRunning;
          if (donePull) {
            const first = (donePull.imported || [])[0];
            const warn = first && first.attachError ? `（挂载提示：${first.attachError}）` : "";
            setTip(`已同步 ${donePull.doneSessions} 条对话到工作区「${first?.workspaceTitle || ""}」${warn}`);
            loadLocal();
          }
          if (donePush) {
            const first = (donePush.imported || [])[0];
            setTip(`已发送 ${donePush.doneSessions} 条对话到「${donePush.peerName}」· ${first?.workspaceTitle || ""}`);
            if (latestPeerRef.current) loadRemote(latestPeerRef.current);
          }
        }, 450);
        return () => clearInterval(tm);
      }, [hasRunning, loadLocal, loadRemote]);

      async function pushSessions(items) {
        const list = Array.isArray(items) ? items : Array.from(lSel.values());
        if (!list.length || !peerId) return;
        const r = await api("sess-transfer-push", {
          target: peerId,
          items: list.map((s) => ({ sessionId: s.sessionId, slug: s.slug, workspaceTitle: s.workspaceTitle, title: s.title })),
          mergeExistingByTitle: mergeExisting,
        });
        if (r && r.ok) {
          const next = r.transfers || [];
          setTransfers(next);
          prevRunningRef.current = new Set(next.filter((t) => t.status === "running").map((t) => t.id));
          setShowXfers(true);
          setLSel(new Map());
        } else {
          setTip("发送失败：" + (r?.error || "未知错误"));
        }
      }

      async function pullSessions(items) {
        const list = Array.isArray(items) ? items : Array.from(rSel.values());
        if (!list.length || !peerId) return;
        const r = await api("sess-transfer-pull", {
          target: peerId,
          items: list.map((s) => ({ sessionId: s.sessionId, slug: s.slug, workspaceTitle: s.workspaceTitle, title: s.title })),
          mergeExistingByTitle: mergeExisting,
        });
        if (r && r.ok) {
          const next = r.transfers || [];
          setTransfers(next);
          prevRunningRef.current = new Set(next.filter((t) => t.status === "running").map((t) => t.id));
          setShowXfers(true);
          setRSel(new Map());
        } else {
          setTip("拉取失败：" + (r?.error || "未知错误"));
        }
      }

      function renderPane(side) {
        const isLeft = side === "left";
        const workspaces = isLeft ? lWorkspaces : rWorkspaces;
        const loading = isLeft ? lLoading : rLoading;
        const err = isLeft ? lErr : rErr;
        const filter = isLeft ? lFilter : rFilter;
        const setFilter = isLeft ? setLFilter : setRFilter;
        const wsFilter = isLeft ? lWsFilter : rWsFilter;
        const setWsFilter = isLeft ? setLWsFilter : setRWsFilter;
        const showWs = isLeft ? lShowWs : rShowWs;
        const setShowWs = isLeft ? setLShowWs : setRShowWs;
        const sel = isLeft ? lSel : rSel;
        const setSel = isLeft ? setLSel : setRSel;

        const q = filter.trim().toLowerCase();
        const visibleGroups = workspaces
          .filter((g) => !wsFilter || g.slug === wsFilter)
          .map((g) => {
            const list = (g.sessions || []).filter((s) => {
              if (s.archived) return false;
              if (s.blank && (s.turns || 0) === 0) return false;
              if (!q) return true;
              return (s.title || "").toLowerCase().includes(q) || (g.title || "").toLowerCase().includes(q);
            });
            return { ...g, sessions: list };
          })
          .filter((g) => g.sessions.length > 0);

        const totalVisible = visibleGroups.reduce((sum, g) => sum + g.sessions.length, 0);
        const keyOf = (s) => `${s.slug}:${s.sessionId}`;
        const toggleOne = (s) => {
          const next = new Map(sel);
          const k = keyOf(s);
          if (next.has(k)) next.delete(k);
          else next.set(k, s);
          setSel(next);
        };
        const toggleGroup = (g) => {
          const next = new Map(sel);
          const allIn = g.sessions.every((s) => next.has(keyOf(s)));
          for (const s of g.sessions) {
            if (allIn) next.delete(keyOf(s));
            else next.set(keyOf(s), s);
          }
          setSel(next);
        };
        const toggleAll = () => {
          if (sel.size > 0 && sel.size >= totalVisible) setSel(new Map());
          else {
            const next = new Map();
            for (const g of visibleGroups) for (const s of g.sessions) next.set(keyOf(s), s);
            setSel(next);
          }
        };

        const self = snap?.self || {};
        const peers = snap?.peers || [];
        const curPeer = peers.find((p) => p.deviceId === peerId);

        return h("div", { className: "daw-pane" },
          h("div", { className: "daw-phead" },
            isLeft
              ? h("div", { className: "daw-prow" },
                  h("span", { style: { fontWeight: 600, fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                    self.name || "本机"),
                  workspaces.length > 1
                    ? h("button", { className: "daw-ibtn bdr" + (showWs || wsFilter ? " on" : ""), onClick: () => setShowWs(!showWs) },
                        "工作区", showWs ? Ico.chevUp(11) : Ico.chevDown(11))
                    : null,
                  h("button", { className: "daw-ibtn", disabled: loading, onClick: loadLocal }, Ico.refresh(13))
                )
              : h("div", { className: "daw-prow" },
                  h("span", { className: "daw-dot", style: { background: curPeer?.online ? "#10B981" : "#6B7280" } }),
                  h("select", { className: "daw-select", value: peerId, onChange: (e) => loadRemote(e.target.value) },
                    peers.length === 0
                      ? h("option", { value: "" }, "未绑定设备")
                      : peers.map((p) => h("option", { key: p.deviceId, value: p.deviceId }, p.name))
                  ),
                  workspaces.length > 1
                    ? h("button", { className: "daw-ibtn bdr" + (showWs || wsFilter ? " on" : ""), onClick: () => setShowWs(!showWs) },
                        "区", showWs ? Ico.chevUp(11) : Ico.chevDown(11))
                    : null,
                  h("button", { className: "daw-ibtn", disabled: loading, onClick: () => peerId && loadRemote(peerId) }, Ico.refresh(13))
                ),

            showWs && workspaces.length > 0
              ? h("div", { className: "daw-roots" },
                  h("button", { className: "daw-chip" + (!wsFilter ? " act" : ""), onClick: () => { setWsFilter(""); setShowWs(false); } }, "全部"),
                  workspaces.map((g) =>
                    h("button", {
                      key: g.slug,
                      className: "daw-chip" + (wsFilter === g.slug ? " act" : ""),
                      onClick: () => { setWsFilter(wsFilter === g.slug ? "" : g.slug); setShowWs(false); },
                    }, g.title)
                  )
                )
              : null,

            h("div", { className: "daw-prow" },
              h("input", {
                className: "daw-input",
                value: filter,
                placeholder: "搜索对话…",
                onChange: (e) => setFilter(e.target.value),
              }),
              h("button", {
                className: "daw-ibtn",
                disabled: loading || !totalVisible,
                onClick: toggleAll,
              }, sel.size > 0 && sel.size >= totalVisible ? "取消" : "全选")
            )
          ),

          h("div", { className: "daw-list" },
            err
              ? h("div", { style: { padding: 14, fontSize: 12, color: "#EF4444", wordBreak: "break-word" } }, err)
              : (!isLeft && !peerId)
                ? h("div", { style: { padding: 16, fontSize: 12, opacity: 0.6, lineHeight: 1.6 } }, "请先在「设置 → Anywhere」扫码绑定设备。")
                : loading && visibleGroups.length === 0
                  ? h("div", { style: { padding: 16, fontSize: 12, opacity: 0.55 } }, "加载中…")
                  : visibleGroups.length === 0
                    ? h("div", { style: { padding: 16, fontSize: 12, opacity: 0.5 } }, "暂无对话")
                    : visibleGroups.map((g) => {
                        const groupAllSel = g.sessions.every((s) => sel.has(keyOf(s)));
                        return h("div", { key: g.slug },
                          h("div", { className: "daw-grp", onClick: () => toggleGroup(g) },
                            h("div", { style: { display: "flex", alignItems: "center", gap: 5, minWidth: 0 } },
                              h("input", { type: "checkbox", checked: groupAllSel, onClick: (e) => e.stopPropagation(), onChange: () => toggleGroup(g), style: { margin: 0, cursor: "pointer" } }),
                              h("span", { style: { opacity: 0.7 } }, Ico.folder(13)),
                              h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, g.title)
                            ),
                            h("span", { style: { fontSize: 10.5, opacity: 0.55, flex: "0 0 auto" } }, String(g.sessions.length))
                          ),
                          g.sessions.map((s) => {
                            const checked = sel.has(keyOf(s));
                            return h("div", {
                              key: keyOf(s),
                              className: "daw-item" + (checked ? (isLeft ? " sel" : " sel-r") : ""),
                              onClick: () => toggleOne(s),
                            },
                              h("input", { type: "checkbox", checked, onClick: (e) => e.stopPropagation(), onChange: () => toggleOne(s), style: { margin: 0, cursor: "pointer", flex: "0 0 auto" } }),
                              h("span", { style: { opacity: 0.55 } }, Ico.chat(13)),
                              h("div", { style: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column" } },
                                h("span", { className: "daw-name", title: s.title }, s.title),
                                h("span", { className: "daw-meta" }, `${s.turns ? s.turns + " 轮 · " : ""}${fmtBytes(s.size)}${s.updatedAt ? " · " + fmtTimeShort(s.updatedAt) : ""}`)
                              ),
                              h("button", {
                                className: "daw-ibtn",
                                title: isLeft ? `发送到右侧「${g.title}」` : `拉取到本机「${g.title}」`,
                                disabled: isLeft ? !peerId : false,
                                onClick: (e) => {
                                  e.stopPropagation();
                                  if (isLeft) pushSessions([s]);
                                  else pullSessions([s]);
                                },
                              }, isLeft ? Ico.right(13) : Ico.left(13))
                            );
                          })
                        );
                      })
          )
        );
      }

      const activeCount = transfers.filter((t) => t.status === "running").length;

      return h("div", { className: isModal ? "daw-modal" : (inSidebar ? "daw-sidebar" : "daw-embed"), "data-daw-origin": "Tongyu3/dsh-anywhere" },
        h("style", null, FM_CSS),
        h("div", { className: "daw-top" },
          h("div", { className: "daw-seg" },
            h("button", {
              className: "daw-seg-btn",
              type: "button",
              onClick: () => (onSwitchTab ? onSwitchTab("files") : openDualFileManager(peerId)),
            }, Ico.folder(13), "文件"),
            h("button", { className: "daw-seg-btn on", type: "button" }, Ico.chat(13), "对话")
          ),
          h("div", { style: { display: "flex", alignItems: "center", gap: 3 } },
            h("div", { className: "daw-seg" },
              h("button", { className: "daw-seg-btn" + (viewMode === "dual" ? " on" : ""), style: { padding: "3px 7px", fontSize: 11 }, onClick: () => setViewMode("dual") }, "双栏"),
              h("button", { className: "daw-seg-btn" + (viewMode === "left" ? " on" : ""), style: { padding: "3px 6px", fontSize: 11 }, onClick: () => setViewMode("left") }, "左"),
              h("button", { className: "daw-seg-btn" + (viewMode === "right" ? " on" : ""), style: { padding: "3px 6px", fontSize: 11 }, onClick: () => setViewMode("right") }, "右")
            ),
            h("button", {
              className: "daw-ibtn" + (showXfers || activeCount > 0 ? " on" : ""),
              title: "同步队列",
              onClick: () => setShowXfers(!showXfers),
            }, Ico.transfer(13), activeCount > 0 ? String(activeCount) : null),
            h("button", {
              className: "daw-ibtn" + (showOpts ? " on" : ""),
              title: "同步选项",
              onClick: () => setShowOpts(!showOpts),
            }, Ico.sliders(13)),
            !isModal
              ? h("button", { className: "daw-ibtn", title: "全屏", onClick: () => openDualSessionManager(peerId) }, Ico.expand(13))
              : h("button", { className: "daw-ibtn", title: "关闭", onClick: onClose }, Ico.close(15))
          )
        ),

        showOpts
          ? h("div", { className: "daw-optbar" },
              h("span", { style: { opacity: 0.7 } }, "工作区落点"),
              h("button", {
                className: "daw-ibtn bdr",
                onClick: () => setMergeExisting(!mergeExisting),
              }, mergeExisting ? "优先合并同名工作区" : "放同步目录同名文件夹")
            )
          : null,

        tip
          ? h("div", { className: "daw-tip" },
              h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, tip),
              h("div", { style: { display: "flex", gap: 4, flex: "0 0 auto" } },
                tip.includes("已同步")
                  ? h("button", { className: "daw-ibtn grn", onClick: () => { try { window.location.reload(); } catch {} } }, "刷新列表")
                  : null,
                h("button", { className: "daw-ibtn", onClick: () => setTip("") }, Ico.close(12))
              )
            )
          : null,

        h("div", { className: "daw-panes" },
          viewMode !== "right" ? renderPane("left") : null,
          viewMode !== "left" ? renderPane("right") : null
        ),

        h("div", { className: "daw-foot" },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 } },
            h("button", {
              className: "daw-ibtn pri",
              disabled: lSel.size === 0 || !peerId,
              onClick: () => pushSessions(),
            }, `发送对话${lSel.size ? ` (${lSel.size})` : ""}`, Ico.right(12)),
            h("button", {
              className: "daw-ibtn grn",
              disabled: rSel.size === 0 || !peerId,
              onClick: () => pullSessions(),
            }, Ico.left(12), `拉取对话${rSel.size ? ` (${rSel.size})` : ""}`)
          ),

          showXfers && transfers.length > 0
            ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 130, overflowY: "auto" } },
                h("div", { className: "daw-prow", style: { justifyContent: "space-between", fontSize: 11, opacity: 0.65 } },
                  h("span", null, "同步记录"),
                  h("button", { className: "daw-ibtn", onClick: async () => { const r = await api("sess-transfer-clear", {}); if (r && r.ok) setTransfers(r.transfers || []); } }, "清空")
                ),
                transfers.slice(0, 6).map((xf) => {
                  const pct = xf.totalBytes > 0 ? Math.min(100, Math.round((xf.doneBytes / xf.totalBytes) * 100)) : (xf.status === "done" ? 100 : 0);
                  const stColor = xf.status === "done" ? "#10B981" : xf.status === "running" ? "#3B82F6" : "#EF4444";
                  return h("div", { key: xf.id, className: "daw-xfer" },
                    h("div", { className: "daw-prow", style: { justifyContent: "space-between" } },
                      h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500 } }, xf.currentLabel || xf.peerName),
                      h("div", { style: { display: "flex", alignItems: "center", gap: 5 } },
                        h("span", { style: { color: stColor } }, xf.status === "done" ? "完成" : xf.status === "running" ? `${pct}%` : (xf.error || "已取消")),
                        xf.status === "running"
                          ? h("button", { className: "daw-ibtn dng", onClick: async () => { const r = await api("sess-transfer-cancel", { xferId: xf.id }); if (r && r.ok) setTransfers(r.transfers || []); } }, "取消")
                          : null
                      )
                    ),
                    h("div", { className: "daw-prog-bg" }, h("div", { className: "daw-prog-fg", style: { width: pct + "%", background: stColor } }))
                  );
                })
              )
            : null
        )
      );
    }

    function AnywhereDualFileOverlay() {
      const [state, setState] = react.useState({ open: false, peerId: "" });
      useHideWhale(state.open);
      react.useEffect(() => {
        const handler = (next) => setState({ open: !!next.open, peerId: next.peerId || "" });
        modalListeners.add(handler);
        const onKey = (e) => { if (e.key === "Escape") setState((s) => (s.open ? { ...s, open: false } : s)); };
        window.addEventListener("keydown", onKey);
        return () => { modalListeners.delete(handler); window.removeEventListener("keydown", onKey); };
      }, []);
      if (!state.open) return null;
      return h("div", { className: "daw-overlay", onClick: (e) => { if (e.target === e.currentTarget) setState({ open: false, peerId: "" }); } },
        h(DualPaneFileManager, { initialPeerId: state.peerId, isModal: true, onClose: () => setState({ open: false, peerId: "" }) })
      );
    }

    function AnywhereDualSessionOverlay() {
      const [state, setState] = react.useState({ open: false, peerId: "" });
      useHideWhale(state.open);
      react.useEffect(() => {
        const handler = (next) => setState({ open: !!next.open, peerId: next.peerId || "" });
        sessionModalListeners.add(handler);
        const onKey = (e) => { if (e.key === "Escape") setState((s) => (s.open ? { ...s, open: false } : s)); };
        window.addEventListener("keydown", onKey);
        return () => { sessionModalListeners.delete(handler); window.removeEventListener("keydown", onKey); };
      }, []);
      if (!state.open) return null;
      return h("div", { className: "daw-overlay", onClick: (e) => { if (e.target === e.currentTarget) setState({ open: false, peerId: "" }); } },
        h(DualPaneSessionManager, { initialPeerId: state.peerId, isModal: true, onClose: () => setState({ open: false, peerId: "" }) })
      );
    }

    /** 右侧栏统一入口面板：dsh anywhere */
    function AnywhereRightSidebarTab() {
      const [tab, setTab] = react.useState("files");
      return tab === "sessions"
        ? h(DualPaneSessionManager, { initialPeerId: "", isModal: false, inSidebar: true, onSwitchTab: (next) => setTab(next) })
        : h(DualPaneFileManager, { initialPeerId: "", isModal: false, inSidebar: true, onSwitchTab: (next) => setTab(next) });
    }

    function AnywhereRightSidebarTitle() {
      return "dsh anywhere";
    }

    function AnywhereGuideIcon() {
      return h("svg", {
        width: 18, height: 18, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
        style: { display: "block", flexShrink: 0 },
      },
        h("rect", { x: 2.5, y: 4.5, width: 12, height: 9, rx: 1.8 }),
        h("path", { d: "M6 17h5" }),
        h("rect", { x: 15.5, y: 9.5, width: 6, height: 10.5, rx: 1.4 }),
        h("path", { d: "M12 7.5h3.5M14 6l1.5 1.5L14 9" })
      );
    }

    function serviceOf(ctx, name) {
      if (!ctx) return undefined;
      try {
        if (typeof ctx.get === "function") {
          const v = ctx.get(name);
          if (v !== undefined && v !== null) return v;
        }
      } catch {}
      try { return ctx[name]; } catch { return undefined; }
    }

    function apply(ctx) {
      try {
        const tabs = serviceOf(ctx, "sidebarRightTabs");
        const slots = serviceOf(ctx, "slots");
        if (tabs && typeof tabs.register === "function") {
          ctx.effect(() => tabs.register({
            id: PKG,
            kind: "dshanywhere",
            priority: "builtin",
            title: () => "dsh anywhere",
            guide: [{
              order: 65,
              title: () => "dsh anywhere",
              description: () => "跨设备双栏文件互传与历史对话同步",
              icon: AnywhereGuideIcon,
            }],
          }), "anywhere: 右侧栏标签类型");
        }

        if (slots && typeof slots.inject === "function" && typeof slots.register === "function") {
          ctx.effect(() => slots.inject("sidebar.right.pane.tab", () => slots.register({
            name: "sidebar.right.pane.tab",
            key: PKG,
          }, AnywhereRightSidebarTab)), "anywhere: 右侧栏面板内容");
          ctx.effect(() => slots.inject("sidebar.right.pane.tab.title", () => slots.register({
            name: "sidebar.right.pane.tab.title",
            key: PKG,
          }, AnywhereRightSidebarTitle)), "anywhere: 右侧栏面板标题");

          ctx.effect(() => slots.inject("settings.section", () => slots.register({
            name: "settings.section",
            id: PKG,
            order: 65,
            label: () => "Anywhere",
          }, AnywhereSettings)), "anywhere: 设置分区");

          ctx.effect(() => slots.inject("shell.overlay", () => slots.register({
            name: "shell.overlay",
            id: PKG + ".files-overlay",
            order: 35,
            label: () => "跨设备文件管理",
          }, AnywhereDualFileOverlay)), "anywhere: 双栏文件浮层");
          ctx.effect(() => slots.inject("shell.overlay", () => slots.register({
            name: "shell.overlay",
            id: PKG + ".sessions-overlay",
            order: 36,
            label: () => "跨设备历史对话互传",
          }, AnywhereDualSessionOverlay)), "anywhere: 双栏对话互传浮层");
        }
      } catch (e) {
        try { console.error("[dsh-anywhere] register UI slots failed:", e); } catch {}
      }
      window.__dshAnywhereUiActive = true;
    }

    exports.apply = apply;
    exports.inject = ["slots", "sidebarRightTabs"];
    return module.exports;
  },
});
