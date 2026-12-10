/**
 * runner.js — CPU実行ロジック本体
 *
 * DOM / 遅延処理 / UI更新 / storage には一切触らない純粋ロジック。
 * 呼び出し側 (script.js) が step() を好きな間隔で呼んで画面を更新するか、
 * run() で最後まで一気に実行するか決める。
 *
 * ブラウザでは window.AsmRunner、Node では module.exports として使える。
 */
(function (global) {
    "use strict";

    /** 命令一覧 (エディタの補完・検証もここを正とする) */
    const OPS = [
        "#string", "adc", "add", "and", "call", "cmp", "dec", "inc",
        "jc", "jmp", "jnc", "jnz", "jz", "lsl", "lsr", "mov", "mul",
        "neg", "not", "or", "pop", "printc", "printn", "push", "rand",
        "ret", "sbc", "sub", "xor",
    ];

    /** 命令ごとのオペランド種別 (エディタの色付け・入力欄の無効化用) */
    const OP_KIND = {
        runnerOp: ["#define", "#string"],          // #string は mov の省略 (文字列を一括書き込み)
        take0p: ["ret"],                            // 引数なし
        take1p: ["inc", "dec", "neg", "not", "lsr", "lsl", "pop", "rand"],
        take1pORv: ["printn", "printc", "push"],    // アドレスか即値
        take2p: ["mov", "add", "adc", "cmp", "mul", "sub", "sbc", "and", "or", "xor"],
        take1l: ["jz", "jnz", "jc", "jnc", "jmp", "call"], // ラベル
    };

    const REGEXP = {
        cInt: /#(0x[0-9A-F]+|(\d+))/,
        cAscii: /"."/,
        var: /0x[0-9A-F]+/,
        vPoint: /\*0x[0-9A-F]+/,
        label: /.*:/,
    };

    /** メモリマップドI/Oのアドレス */
    const IO_ADDR = { DDRA: 1, DDRB: 2, PORTA: 3, PORTB: 4, PINA: 5, PINB: 6 };

    /**
     * 実行モードのマジックバイト。
     * アドレス 0x07 に 0x71 を書くと無遅延同期実行モード (state.fastMode) に入り、
     * 0x00 を書くと通常モードに戻る。それ以外の値を書いてもモードは変わらない。
     * 実際に遅延を止めるかどうかは呼び出し側 (script.js の RUN) が fastMode を見て決める。
     */
    const MAGIC_ADDR = 0x07;
    const MAGIC_FAST = 0x71;

    /**
     * CPU状態を作る。
     * memory は Uint8Array(256) を包んだ Proxy で、0x07 への書き込みを検知して
     * state.fastMode を切り替える。通常のインデックス読み書きのほか、
     * length / Array.from / fill / set / slice などもそのまま使える
     * (メソッドは元の Uint8Array に bind されるため、fill/set は trap を通らない)。
     * @param {{memory?: ArrayLike<number>, pc?: number, zf?: number, cf?: number, sp?: number, rc?: number}} [init]
     */
    function createState(init = {}) {
        const raw = new Uint8Array(256);
        if (init.memory) raw.set(init.memory);
        const state = {
            memory: null,
            pc: init.pc || 0,
            zf: init.zf || 0,
            cf: init.cf || 0,
            sp: init.sp === undefined ? 255 : init.sp,
            rc: init.rc || 0, // 総実行数
            fastMode: raw[MAGIC_ADDR] === MAGIC_FAST,
        };
        state.memory = new Proxy(raw, {
            get(target, prop) {
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
            set(target, prop, value) {
                const ok = Reflect.set(target, prop, value, target);
                if (prop === String(MAGIC_ADDR)) {
                    if (target[MAGIC_ADDR] === MAGIC_FAST) state.fastMode = true;
                    else if (target[MAGIC_ADDR] === 0x00) state.fastMode = false;
                }
                return ok;
            },
        });
        return state;
    }

    /** ラベル名 -> 行番号 の対応表を作る */
    function buildLabels(code) {
        const labels = {};
        code.forEach((row, idx) => {
            if (row[0] && row[0].toString().endsWith(":")) {
                labels[row[0].toString().replace(":", "")] = idx;
            }
        });
        return labels;
    }

    /**
     * オペランドの値を解決する。
     * #10 / #0x10: 即値, "A": 文字コード, 0x10: メモリの値, *0x10: 間接参照
     */
    function getVal(operand, memory) {
        if (typeof operand !== "string" || operand === "") return 0;
        if (operand.startsWith("#")) return parseInt(operand.slice(1));
        if (operand.startsWith('"')) return operand.charCodeAt(1);
        if (operand.startsWith("*")) return memory[memory[parseInt(operand.slice(1), 16)]];
        if (operand.startsWith("0x")) return memory[parseInt(operand, 16)];
        return 0;
    }

    /** 書き込み先オペランド (0x10 / *0x10) を実アドレスに解決する */
    function resolveAddress(operand, memory) {
        if (operand && operand[0] === "*") return memory[parseInt(operand.slice(1), 16)];
        return parseInt(operand, 16) || 0;
    }

    /**
     * I/O同期: 入力16bit (PA0-7, PB0-7) を DDR でマスクして PINA/PINB に書き、
     * PORTA/PORTB から出力16bitを返す。チェックボックスとの対応付けは呼び出し側。
     * @param {Uint8Array} memory
     * @param {boolean[]} inputs 長さ16
     * @returns {boolean[]} 出力 長さ16
     */
    function syncIO(memory, inputs) {
        let pina = 0, pinb = 0;
        inputs.forEach((on, i) => {
            if (!on) return;
            if (i < 8) pina |= 1 << i;
            else pinb |= 1 << (i - 8);
        });
        memory[IO_ADDR.PINA] = (~memory[IO_ADDR.DDRA] & 0xff) & pina;
        memory[IO_ADDR.PINB] = (~memory[IO_ADDR.DDRB] & 0xff) & pinb;
        const outputs = [];
        for (let i = 0; i < 16; i++) {
            const port = i < 8 ? memory[IO_ADDR.PORTA] : memory[IO_ADDR.PORTB];
            outputs.push(!!(port & (1 << (i % 8))));
        }
        return outputs;
    }

    /**
     * 1命令だけ実行する。空行・ラベル行は読み飛ばすので、
     * STEP 1回 = 命令1個 (従来はラベル行でも1ステップ消費していた)。
     *
     * @param {ReturnType<typeof createState>} state 破壊的に更新される
     * @param {[string,string,string][]} code
     * @param {Object} [labels] 省略時は毎回 buildLabels する。連続実行時は渡すと速い
     * @returns {{done: boolean, pcBefore: number, op: string|null, output: string, logs: string[]}}
     *   done: プログラム末尾に到達した (state.pc は 0 に戻る)
     *   output: この命令で printn/printc が出した文字列
     *   logs: この命令で出たログ行
     */
    function step(state, code, labels) {
        labels = labels || buildLabels(code);
        const memory = state.memory;
        const logs = [];
        let output = "";

        // 空行・ラベル行を読み飛ばす
        while (state.pc < code.length && (!code[state.pc][0] || code[state.pc][0].toString().endsWith(":"))) {
            state.pc++;
        }
        if (state.pc >= code.length) {
            state.pc = 0;
            logs.push("end of program.");
            return { done: true, pcBefore: state.pc, op: null, output, logs, fastMode: state.fastMode };
        }

        const pcBefore = state.pc;
        let [op, arg1, arg2] = code[state.pc];
        op = op.toLowerCase();
        const addr = resolveAddress(arg1, memory);
        let lastResult = null;
        let nextPc = state.pc + 1;

        state.rc++;
        logs.push(`L${state.pc} ${op} ${arg1} ${arg2}`);

        const jumpTo = (label) => {
            if (label in labels) {
                nextPc = labels[label];
            } else {
                logs.push(`WARN: UNKNOWN LABEL ${label}`);
                nextPc = code.length;
            }
        };

        switch (op) {
            case "#string": {
                // mov の省略: 文字列の各文字と終端の0を addr から順に書き込む。
                // 引用符は除く。実行数も通常の命令として1つ数える (rc-- しない)
                const text = arg1.length >= 2 && arg1.startsWith('"') && arg1.endsWith('"')
                    ? arg1.slice(1, -1)
                    : arg1;
                const bf = new TextEncoder().encode(text);
                // memory.set だと Proxy の trap を通らないので1バイトずつ書く
                // (0x07 に 0x71 が書かれた場合もマジックバイトとして効く)
                bf.forEach((byte, i) => { memory[parseInt(arg2, 16) + i] = byte; });
                memory[parseInt(arg2, 16) + bf.length] = 0;
                break;
            }
            case "mov":
                memory[addr] = getVal(arg2, memory);
                break;
            case "add": {
                const result = memory[addr] + getVal(arg2, memory);
                memory[addr] = result % 256;
                state.cf = result > 255 ? 1 : 0;
                lastResult = memory[addr];
                break;
            }
            case "adc": {
                const result = memory[addr] + getVal(arg2, memory) + state.cf;
                state.cf = result > 255 ? 1 : 0;
                memory[addr] = result % 256;
                lastResult = memory[addr];
                break;
            }
            case "mul":
                memory[addr] = (memory[addr] * getVal(arg2, memory)) % 256;
                lastResult = memory[addr];
                break;
            case "inc":
                memory[addr] = (memory[addr] + 1) % 256;
                lastResult = memory[addr];
                break;
            case "dec":
                memory[addr] = (memory[addr] - 1 + 256) % 256;
                lastResult = memory[addr];
                break;
            case "cmp": {
                const val = getVal(arg2, memory);
                lastResult = memory[addr] - val;
                state.cf = memory[addr] < val ? 1 : 0;
                break;
            }
            case "jz": if (state.zf === 1) jumpTo(arg1); break;
            case "jnz": if (state.zf === 0) jumpTo(arg1); break;
            case "jc": if (state.cf === 1) jumpTo(arg1); break;
            case "jnc": if (state.cf === 0) jumpTo(arg1); break;
            case "jmp": jumpTo(arg1); break;
            case "printn":
                output += getVal(arg1, memory).toString();
                break;
            case "printc":
                output += String.fromCharCode(getVal(arg1, memory));
                break;
            case "sub": {
                const val = getVal(arg2, memory);
                state.cf = memory[addr] < val ? 1 : 0;
                memory[addr] = (memory[addr] - val + 256) % 256;
                lastResult = memory[addr];
                break;
            }
            case "sbc": {
                const val = getVal(arg2, memory);
                const result = memory[addr] - val - state.cf;
                state.cf = memory[addr] < val + state.cf ? 1 : 0;
                memory[addr] = (result + 256) % 256;
                lastResult = memory[addr];
                break;
            }
            case "not":
                memory[addr] = (~memory[addr]) & 0xff;
                lastResult = memory[addr];
                break;
            case "and":
                memory[addr] &= getVal(arg2, memory);
                lastResult = memory[addr];
                break;
            case "or":
                memory[addr] |= getVal(arg2, memory);
                lastResult = memory[addr];
                break;
            case "xor":
                memory[addr] ^= getVal(arg2, memory);
                lastResult = memory[addr];
                break;
            case "lsl": {
                const result = memory[addr] << 1;
                state.cf = result > 255 ? 1 : 0;
                memory[addr] = result % 256;
                lastResult = memory[addr];
                break;
            }
            case "lsr":
                state.cf = memory[addr] & 0x01;
                memory[addr] >>= 1;
                lastResult = memory[addr];
                break;
            case "neg":
                memory[addr] = (~memory[addr] + 1) & 0xff;
                lastResult = memory[addr];
                break;
            case "call":
                memory[state.sp] = state.pc + 1; // 戻りアドレス (8bitに切り捨て)
                state.sp--;
                jumpTo(arg1);
                break;
            case "ret":
                state.sp++;
                nextPc = memory[state.sp];
                break;
            case "push":
                memory[state.sp] = getVal(arg1, memory);
                state.sp--;
                break;
            case "pop":
                state.sp++;
                memory[addr] = memory[state.sp];
                lastResult = memory[addr];
                break;
            case "rand":
                memory[addr] = Math.floor(Math.random() * 256);
                lastResult = memory[addr];
                break;
            default:
                state.rc--;
                logs.push("WARN: UNKNOWN OP");
                break;
        }

        if (lastResult !== null) state.zf = lastResult === 0 ? 1 : 0;
        if (Number.isNaN(lastResult)) state.zf = 1;
        state.pc = nextPc;

        return { done: false, pcBefore, op, output, logs, fastMode: state.fastMode };
    }

    /**
     * 最後まで (または実行数上限まで) 同期実行する。従来の RUN* 相当。
     * 途中で止められないので、止めたい場合は step() を呼び出し側で回すこと。
     *
     * @param {ReturnType<typeof createState>} state
     * @param {[string,string,string][]} code
     * @param {{maxRc?: number, logLimit?: number}} [opts]
     *   maxRc: state.rc がこれを超えたら打ち切る (既定 10,000,000、従来と同じ累計判定)
     *   logLimit: 保持するログ行数 (既定 80。従来は全件積んで最後に80行へ切っていた)
     * @returns {{done: boolean, reason: "end"|"limit", steps: number, output: string, logs: string[]}}
     */
    function run(state, code, opts = {}) {
        const maxRc = opts.maxRc === undefined ? 10_000_000 : opts.maxRc;
        const logLimit = opts.logLimit === undefined ? 80 : opts.logLimit;
        const labels = buildLabels(code);
        let output = "";
        let logs = [];
        let steps = 0;
        while (true) {
            if (state.rc > maxRc) {
                logs.push(`limit ${maxRc.toLocaleString("en-US")}`);
                return { done: false, reason: "limit", steps, output, logs: logs.slice(-logLimit) };
            }
            const r = step(state, code, labels);
            steps++;
            output += r.output;
            logs.push(...r.logs);
            if (logs.length > logLimit * 4) logs = logs.slice(-logLimit);
            if (r.done) {
                return { done: true, reason: "end", steps, output, logs: logs.slice(-logLimit) };
            }
        }
    }

    /** オペランド文字列の種別 (エディタの検証・色付け用) */
    function operandType(s) {
        if (!s) return "null";
        if (REGEXP.label.test(s)) return "l";
        if (REGEXP.cAscii.test(s)) return "v";
        if (REGEXP.cInt.test(s)) return "v";
        if (REGEXP.vPoint.test(s)) return "p";
        if (REGEXP.var.test(s)) return "p";
        return "notype";
    }

    /** 貼り付けテキスト (空白/カンマ区切り) を asm 行配列に変換する */
    function parseAsmText(text) {
        return text.trim().split("\n").map((line) => {
            const parts = line.trim().split(/[\s,]+/);
            return [parts[0] || "", parts[1] || "", parts[2] || ""];
        });
    }

    const api = {
        OPS, OP_KIND, REGEXP, IO_ADDR, MAGIC_ADDR, MAGIC_FAST,
        createState, buildLabels, getVal, resolveAddress,
        syncIO, step, run, operandType, parseAsmText,
    };

    global.AsmRunner = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
