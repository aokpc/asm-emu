/**
 * 16bit CPU エミュレータのコアロジック (DOM・遅延・storage に触らない)。
 * ブラウザでは window.AsmRunner16、Node では module.exports。
 *
 * 仕様:
 *   RAM 2KiB 0x0000-0x07FF / IO 0x0801-0x0807 / フラッシュ 32KiB 0x8000-0xFFFF
 *   汎用レジスタ r0-r15 (16bit)、SP・PC は別持ち、ZF・CF
 *   命令は 16bit x 3 固定 (6バイト): word0=[opcode8|mode1 4|mode2 4], word1, word2
 *   16bitアクセスはビッグエンディアン、ロード・ストアアーキテクチャ
 *   IO: 0x0801 DDRA, 0x0802 DDRB, 0x0803 PORTA, 0x0804 PORTB,
 *       0x0805 PINA, 0x0806 PINB, 0x0807 マジックバイト (0x71 で無遅延実行)
 */
(function (global) {
    "use strict";

    const RAM_SIZE = 0x800;          // 2KiB
    const FLASH_BASE = 0x8000;
    const FLASH_SIZE = 0x8000;       // 32KiB
    const IO_BASE = 0x0800;
    const IO_ADDR = {
        DDRA: 0x0801, DDRB: 0x0802, PORTA: 0x0803, PORTB: 0x0804,
        PINA: 0x0805, PINB: 0x0806, MAGIC: 0x0807,
    };
    const MAGIC_FAST = 0x71;
    const INSTR_SIZE = 6;

    const OPS = [
        "nop", "halt", "mov", "load", "loadb", "store", "storeb",
        "add", "adc", "sub", "sbc", "mul", "div", "mod",
        "and", "or", "xor", "not", "neg", "inc", "dec",
        "lsl", "lsr", "asr", "cmp",
        "jmp", "jz", "jnz", "jc", "jnc", "call", "ret",
        "push", "pop", "printn", "printc", "rand",
    ];
    const OPCODE = Object.fromEntries(OPS.map((op, i) => [op, i]));
    // オペランド種別 (エディタ補完・検証用)
    const OP_KIND = {
        take0: ["nop", "halt", "ret"],
        take1r: ["not", "neg", "inc", "dec", "pop", "rand"],
        take1v: ["jmp", "jz", "jnz", "jc", "jnc", "call", "push", "printn", "printc"],
        take2: ["mov", "load", "loadb", "store", "storeb",
            "add", "adc", "sub", "sbc", "mul", "div", "mod",
            "and", "or", "xor", "lsl", "lsr", "asr", "cmp"],
    };

    // アドレッシングモード
    const MODE = { NONE: 0, REG: 1, IMM: 2, MEM: 3, MEMREG: 4, MEMREGREG: 5 };
    const MODE_NAME = ["", "reg", "imm", "mem", "memreg", "memregreg"];

    // ---------------------------------------------------------------- 状態
    function createState(init = {}) {
        const ram = new Uint8Array(RAM_SIZE);
        if (init.ram) ram.set(init.ram.slice(0, RAM_SIZE));
        return {
            regs: new Uint16Array(16),
            sp: init.sp === undefined ? RAM_SIZE : init.sp,
            pc: init.pc === undefined ? FLASH_BASE : init.pc,
            zf: init.zf || 0,
            cf: init.cf || 0,
            rc: init.rc || 0,
            ram,
            io: new Uint8Array(8), // 0x0800-0x0807
            flash: init.flash || new Uint8Array(FLASH_SIZE).fill(0xff),
            fastMode: false,
            halted: false,
        };
    }

    function readByte(state, addr) {
        addr &= 0xffff;
        if (addr < RAM_SIZE) return state.ram[addr];
        if (addr >= IO_BASE && addr < IO_BASE + 8) return state.io[addr - IO_BASE];
        if (addr >= FLASH_BASE) return state.flash[addr - FLASH_BASE];
        return 0;
    }
    function writeByte(state, addr, value) {
        addr &= 0xffff;
        value &= 0xff;
        if (addr < RAM_SIZE) { state.ram[addr] = value; return; }
        if (addr >= IO_BASE && addr < IO_BASE + 8) {
            state.io[addr - IO_BASE] = value;
            if (addr === IO_ADDR.MAGIC) {
                if (value === MAGIC_FAST) state.fastMode = true;
                else if (value === 0x00) state.fastMode = false;
            }
        }
        // フラッシュ・未使用領域への書き込みは無視
    }
    // 16bit BE アクセス
    const read16 = (state, addr) =>
        (readByte(state, addr) << 8) | readByte(state, (addr + 1) & 0xffff);
    function write16(state, addr, value) {
        writeByte(state, addr, (value >> 8) & 0xff);
        writeByte(state, (addr + 1) & 0xffff, value & 0xff);
    }

    /** IN チェックボックス (16個: PA0-7, PB0-7) と PIN/PORT を同期し OUT を返す */
    function syncIO(state, inputs) {
        let inA = 0, inB = 0;
        for (let i = 0; i < 8; i++) {
            if (inputs[i]) inA |= 1 << i;
            if (inputs[8 + i]) inB |= 1 << i;
        }
        const io = state.io;
        io[IO_ADDR.PINA - IO_BASE] = (~io[IO_ADDR.DDRA - IO_BASE]) & inA & 0xff;
        io[IO_ADDR.PINB - IO_BASE] = (~io[IO_ADDR.DDRB - IO_BASE]) & inB & 0xff;
        const outputs = [];
        for (let i = 0; i < 8; i++) outputs.push(!!(io[IO_ADDR.PORTA - IO_BASE] & (1 << i)));
        for (let i = 0; i < 8; i++) outputs.push(!!(io[IO_ADDR.PORTB - IO_BASE] & (1 << i)));
        return outputs;
    }

    // ---------------------------------------------------------------- アセンブラ
    const isLabelRow = (row) => typeof row[0] === "string" && row[0].endsWith(":");
    const isEmptyRow = (row) => !row[0] && !row[1] && !row[2];

    function parseNumber(text) {
        if (/^-?0x[0-9a-fA-F]+$/.test(text)) return parseInt(text, 16);
        if (/^-?\d+$/.test(text)) return parseInt(text, 10);
        return null;
    }

    /**
     * オペランド文字列を {mode, value} にする。labels は名前→アドレス。
     * 形式: rN / #数値 / #ラベル / ラベル / [数値] / [ラベル] / [rN] / [rN+rM] / "A"
     */
    function parseOperand(text, labels) {
        if (text === undefined || text === null || text === "") {
            return { mode: MODE.NONE, value: 0 };
        }
        text = String(text).trim();
        let m;
        if ((m = text.match(/^r(\d+)$/i))) {
            const n = Number(m[1]);
            if (n > 15) return { error: `レジスタ範囲外: ${text}` };
            return { mode: MODE.REG, value: n };
        }
        if ((m = text.match(/^"(.)"$/))) {
            return { mode: MODE.IMM, value: m[1].codePointAt(0) };
        }
        if (text.startsWith("#")) {
            const body = text.slice(1);
            const num = parseNumber(body);
            if (num !== null) return { mode: MODE.IMM, value: num & 0xffff };
            if (labels && body in labels) return { mode: MODE.IMM, value: labels[body] };
            return { error: `未定義ラベル: ${body}` };
        }
        if ((m = text.match(/^\[\s*(.+?)\s*\]$/))) {
            const inner = m[1];
            const rr = inner.match(/^r(\d+)\s*\+\s*r(\d+)$/i);
            if (rr) {
                const a = Number(rr[1]), b = Number(rr[2]);
                if (a > 15 || b > 15) return { error: `レジスタ範囲外: ${text}` };
                return { mode: MODE.MEMREGREG, value: (a << 8) | b };
            }
            const r = inner.match(/^r(\d+)$/i);
            if (r) {
                const n = Number(r[1]);
                if (n > 15) return { error: `レジスタ範囲外: ${text}` };
                return { mode: MODE.MEMREG, value: n };
            }
            const num = parseNumber(inner);
            if (num !== null) return { mode: MODE.MEM, value: num & 0xffff };
            if (labels && inner in labels) return { mode: MODE.MEM, value: labels[inner] };
            return { error: `未定義ラベル: ${inner}` };
        }
        // 裸のラベル / 数値 (分岐先など即値として)
        const num = parseNumber(text);
        if (num !== null) return { mode: MODE.IMM, value: num & 0xffff };
        if (labels && text in labels) return { mode: MODE.IMM, value: labels[text] };
        return { error: `未定義ラベル: ${text}` };
    }

    /** rodata 行 [ラベル, 種別, 値] をバイト列にする。種別 dw/db/str */
    function rodataBytes(row) {
        const [, type, value] = row;
        const text = String(value ?? "").trim();
        if (type === "str") {
            const bytes = [...new TextEncoder().encode(text)];
            bytes.push(0);
            return { bytes };
        }
        if (type === "dw" || type === "db") {
            if (!text) return { bytes: [] };
            const bytes = [];
            for (const part of text.split(",")) {
                const num = parseNumber(part.trim());
                if (num === null) return { error: `数値でない: ${part}` };
                if (type === "dw") bytes.push((num >> 8) & 0xff, num & 0xff);
                else bytes.push(num & 0xff);
            }
            return { bytes };
        }
        return { error: `不明なrodata種別: ${type}` };
    }

    /**
     * コード行と rodata 行をフラッシュイメージにする。
     * 配置: 0x8000 からコード (6バイト/命令)、2バイト境界に揃えて rodata。
     * @returns {{flash, labels, errors: {row:number, message:string}[],
     *            codeEnd:number, rodataStart:number, rodataEnd:number,
     *            rowAddr: (number|null)[]}}
     */
    function assemble(codeRows, rodataRows = []) {
        const errors = [];
        const labels = {};
        const rowAddr = codeRows.map(() => null);
        let addr = FLASH_BASE;
        // 1パス目: コードラベル
        codeRows.forEach((row, i) => {
            if (isEmptyRow(row)) return;
            if (isLabelRow(row)) {
                const name = row[0].slice(0, -1);
                if (name in labels) errors.push({ row: i, message: `ラベル重複: ${name}` });
                labels[name] = addr;
                rowAddr[i] = addr;
                return;
            }
            rowAddr[i] = addr;
            addr += INSTR_SIZE;
        });
        const codeEnd = addr;
        // rodata 配置
        let rodataStart = codeEnd % 2 ? codeEnd + 1 : codeEnd;
        addr = rodataStart;
        const rodataData = [];
        rodataRows.forEach((row, i) => {
            if (!row[0] && !row[1] && !row[2]) return;
            const { bytes, error } = rodataBytes(row);
            if (error) { errors.push({ row: -1 - i, message: error }); return; }
            if (row[0]) {
                if (row[0] in labels) errors.push({ row: -1 - i, message: `ラベル重複: ${row[0]}` });
                labels[row[0]] = addr;
            }
            rodataData.push({ addr, bytes });
            addr += bytes.length;
        });
        const rodataEnd = addr;
        if (rodataEnd > FLASH_BASE + FLASH_SIZE) {
            errors.push({ row: -1, message: "フラッシュ容量超過" });
        }
        // 2パス目: エンコード
        const flash = new Uint8Array(FLASH_SIZE).fill(0xff);
        const put16 = (a, v) => {
            if (a >= FLASH_BASE && a + 1 < FLASH_BASE + FLASH_SIZE) {
                flash[a - FLASH_BASE] = (v >> 8) & 0xff;
                flash[a - FLASH_BASE + 1] = v & 0xff;
            }
        };
        codeRows.forEach((row, i) => {
            if (isEmptyRow(row) || isLabelRow(row)) return;
            const op = String(row[0]).toLowerCase();
            if (!(op in OPCODE)) {
                errors.push({ row: i, message: `不明な命令: ${row[0]}` });
                return;
            }
            const o1 = parseOperand(row[1], labels);
            const o2 = parseOperand(row[2], labels);
            if (o1.error) errors.push({ row: i, message: o1.error });
            if (o2.error) errors.push({ row: i, message: o2.error });
            const a = rowAddr[i];
            put16(a, (OPCODE[op] << 8) | ((o1.mode || 0) << 4) | (o2.mode || 0));
            put16(a + 2, o1.value || 0);
            put16(a + 4, o2.value || 0);
        });
        for (const { addr: a, bytes } of rodataData) {
            bytes.forEach((b, j) => {
                if (a + j < FLASH_BASE + FLASH_SIZE) flash[a + j - FLASH_BASE] = b;
            });
        }
        return { flash, labels, errors, codeEnd, rodataStart, rodataEnd, rowAddr };
    }

    // ---------------------------------------------------------------- 逆アセンブル
    function operandText(mode, value) {
        switch (mode) {
            case MODE.REG: return `r${value}`;
            case MODE.IMM: return `#0x${value.toString(16)}`;
            case MODE.MEM: return `[0x${value.toString(16)}]`;
            case MODE.MEMREG: return `[r${value}]`;
            case MODE.MEMREGREG: return `[r${value >> 8}+r${value & 0xff}]`;
            default: return "";
        }
    }
    function disassemble(flash, addr) {
        if (addr < FLASH_BASE || addr + INSTR_SIZE > FLASH_BASE + FLASH_SIZE) return null;
        const o = addr - FLASH_BASE;
        const w0 = (flash[o] << 8) | flash[o + 1];
        const w1 = (flash[o + 2] << 8) | flash[o + 3];
        const w2 = (flash[o + 4] << 8) | flash[o + 5];
        const op = OPS[w0 >> 8];
        if (op === undefined) return { op: null, text: "???", words: [w0, w1, w2] };
        const a1 = operandText((w0 >> 4) & 0xf, w1);
        const a2 = operandText(w0 & 0xf, w2);
        return {
            op, words: [w0, w1, w2],
            text: [op, a1, a2].filter(Boolean).join(" "),
        };
    }

    // ---------------------------------------------------------------- 実行
    function operandValue(state, mode, value) {
        switch (mode) {
            case MODE.REG: return state.regs[value & 0xf];
            case MODE.IMM: return value;
            case MODE.MEM: return read16(state, value);
            case MODE.MEMREG: return read16(state, state.regs[value & 0xf]);
            case MODE.MEMREGREG:
                return read16(state, (state.regs[value >> 8] + state.regs[value & 0xff]) & 0xffff);
            default: return 0;
        }
    }
    function operandAddr(state, mode, value) {
        switch (mode) {
            case MODE.MEM: return value;
            case MODE.MEMREG: return state.regs[value & 0xf];
            case MODE.MEMREGREG:
                return (state.regs[value >> 8] + state.regs[value & 0xff]) & 0xffff;
            default: return 0;
        }
    }

    /**
     * 1命令実行する。
     * @returns {{done:boolean, pcBefore:number, op:string|null, output:string, logs:string[]}}
     */
    function step(state) {
        const logs = [];
        let output = "";
        const pcBefore = state.pc;
        if (state.halted || state.pc < FLASH_BASE ||
            state.pc + INSTR_SIZE > FLASH_BASE + FLASH_SIZE) {
            return { done: true, pcBefore, op: null, output, logs };
        }
        const o = state.pc - FLASH_BASE;
        const w0 = (state.flash[o] << 8) | state.flash[o + 1];
        const w1 = (state.flash[o + 2] << 8) | state.flash[o + 3];
        const w2 = (state.flash[o + 4] << 8) | state.flash[o + 5];
        const op = OPS[w0 >> 8];
        const m1 = (w0 >> 4) & 0xf, m2 = w0 & 0xf;
        if (op === undefined) {
            logs.push(`WARN: UNKNOWN OPCODE 0x${(w0 >> 8).toString(16)} at 0x${state.pc.toString(16)}`);
            state.halted = true;
            return { done: true, pcBefore, op: null, output, logs };
        }
        state.rc++;
        let nextPc = state.pc + INSTR_SIZE;
        let lastResult = null;
        const dst = m1 === MODE.REG ? w1 & 0xf : -1;
        const src = () => operandValue(state, m2, w2);
        const setDst = (v) => { if (dst >= 0) state.regs[dst] = v & 0xffff; lastResult = v & 0xffff; };

        switch (op) {
            case "nop": break;
            case "halt": state.halted = true; break;
            case "mov": setDst(src()); break;
            case "load": setDst(read16(state, operandAddr(state, m2, w2))); break;
            case "loadb": setDst(readByte(state, operandAddr(state, m2, w2))); break;
            case "store": write16(state, operandAddr(state, m1, w1), src()); break;
            case "storeb": writeByte(state, operandAddr(state, m1, w1), src() & 0xff); break;
            case "add": case "adc": {
                const r = state.regs[dst] + src() + (op === "adc" ? state.cf : 0);
                state.cf = r > 0xffff ? 1 : 0;
                setDst(r);
                break;
            }
            case "sub": case "sbc": {
                const s = src() + (op === "sbc" ? state.cf : 0);
                state.cf = state.regs[dst] < s ? 1 : 0;
                setDst(state.regs[dst] - s);
                break;
            }
            case "mul": setDst((state.regs[dst] * src()) & 0xffff); break;
            case "div": {
                const s = src();
                if (s === 0) { logs.push("WARN: DIV BY ZERO"); setDst(0); }
                else setDst(Math.floor(state.regs[dst] / s));
                break;
            }
            case "mod": {
                const s = src();
                if (s === 0) { logs.push("WARN: DIV BY ZERO"); setDst(0); }
                else setDst(state.regs[dst] % s);
                break;
            }
            case "and": setDst(state.regs[dst] & src()); break;
            case "or": setDst(state.regs[dst] | src()); break;
            case "xor": setDst(state.regs[dst] ^ src()); break;
            case "not": setDst(~state.regs[dst]); break;
            case "neg": setDst(-state.regs[dst]); break;
            case "inc": setDst(state.regs[dst] + 1); break;
            case "dec": setDst(state.regs[dst] - 1); break;
            case "lsl": case "lsr": case "asr": {
                const n = m2 === MODE.NONE ? 1 : src() & 0x1f;
                let v = state.regs[dst];
                for (let i = 0; i < n; i++) {
                    if (op === "lsl") { state.cf = (v >> 15) & 1; v = (v << 1) & 0xffff; }
                    else if (op === "lsr") { state.cf = v & 1; v >>= 1; }
                    else { state.cf = v & 1; v = ((v & 0x8000) | (v >> 1)) & 0xffff; }
                }
                setDst(v);
                break;
            }
            case "cmp": {
                const s = src();
                state.cf = state.regs[dst] < s ? 1 : 0;
                lastResult = (state.regs[dst] - s) & 0xffff;
                break;
            }
            case "jmp": nextPc = operandValue(state, m1, w1); break;
            case "jz": if (state.zf === 1) nextPc = operandValue(state, m1, w1); break;
            case "jnz": if (state.zf === 0) nextPc = operandValue(state, m1, w1); break;
            case "jc": if (state.cf === 1) nextPc = operandValue(state, m1, w1); break;
            case "jnc": if (state.cf === 0) nextPc = operandValue(state, m1, w1); break;
            case "call":
                state.sp = (state.sp - 2) & 0xffff;
                write16(state, state.sp, nextPc);
                nextPc = operandValue(state, m1, w1);
                break;
            case "ret":
                nextPc = read16(state, state.sp);
                state.sp = (state.sp + 2) & 0xffff;
                break;
            case "push":
                state.sp = (state.sp - 2) & 0xffff;
                write16(state, state.sp, operandValue(state, m1, w1));
                break;
            case "pop":
                setDst(read16(state, state.sp));
                state.sp = (state.sp + 2) & 0xffff;
                break;
            case "printn": output += operandValue(state, m1, w1).toString(); break;
            case "printc": output += String.fromCharCode(operandValue(state, m1, w1) & 0xff); break;
            case "rand": setDst(Math.floor(Math.random() * 65536)); break;
        }
        if (lastResult !== null) state.zf = lastResult === 0 ? 1 : 0;
        state.pc = nextPc & 0xffff;
        return { done: state.halted, pcBefore, op, output, logs };
    }

    /** 無遅延で最後まで実行 (RUN* 相当) */
    function run(state, opts = {}) {
        const maxRc = opts.maxRc === undefined ? 10_000_000 : opts.maxRc;
        const logLimit = opts.logLimit === undefined ? 80 : opts.logLimit;
        let output = "";
        const logs = [];
        let steps = 0;
        while (true) {
            const r = step(state);
            steps++;
            output += r.output;
            for (const log of r.logs) logs.push(log);
            if (logs.length > logLimit) logs.splice(0, logs.length - logLimit);
            if (r.done) return { done: true, reason: "end", steps, output, logs };
            if (state.rc > maxRc) return { done: false, reason: "limit", steps, output, logs };
        }
    }

    const api = {
        RAM_SIZE, FLASH_BASE, FLASH_SIZE, IO_BASE, IO_ADDR, MAGIC_FAST, INSTR_SIZE,
        OPS, OP_KIND, MODE, MODE_NAME,
        createState, readByte, writeByte, read16, write16, syncIO,
        parseOperand, rodataBytes, assemble, disassemble, step, run,
        isLabelRow, isEmptyRow,
    };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    global.AsmRunner16 = api;
})(typeof window !== "undefined" ? window : globalThis);
