/**
 * script.js — UI担当
 *
 * index.html の要素はここで動的生成する。
 * CPU実行ロジックは runner.js (AsmRunner) に任せ、
 * 遅延処理 (RUNのタイマー) / UI更新 / localStorage 更新はここが持つ。
 */
"use strict";

const R = window.AsmRunner;

// キャッシュ対策のバージョン。js/css/example を変えたら index.html / c.html と一緒に上げる
const ASSET_VERSION = "20261211-11";

// ---------------------------------------------------------------- 状態

function loadJSON(key, fallback) {
    try {
        const v = JSON.parse(localStorage.getItem(key) || "null");
        return v === null ? fallback : v;
    } catch {
        return fallback;
    }
}

const savedParam = loadJSON("param", {});
const cpu = R.createState({
    memory: loadJSON("memory", []),
    pc: savedParam.PC || 0,
    zf: savedParam.ZF || 0,
    cf: savedParam.CF || 0,
    sp: savedParam.SP === undefined ? 255 : savedParam.SP,
    rc: savedParam.RC || 0,
});
let delay = savedParam.DT || 0; // 実行遅延 (ms)。CPU状態ではなくUI側の設定

/** @type {[string,string,string][]} asmエディタの行 */
let asmOps = loadJSON("asm", []);
if (!asmOps.length) asmOps = [["", "", ""], ["", "", ""], ["", "", ""]];

let logs = [];
let runTimer = null; // RUN中はタイマーID、停止中は null

function save() {
    localStorage.setItem("asm", JSON.stringify(asmOps));
    localStorage.setItem("memory", JSON.stringify(Array.from(cpu.memory)));
    localStorage.setItem("param", JSON.stringify({
        DT: delay, RC: cpu.rc, PC: cpu.pc, ZF: cpu.zf, CF: cpu.cf, SP: cpu.sp,
    }));
}

// ---------------------------------------------------------------- DOM生成

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
}

const menuParent = el("div", "menu");
const mainParent = el("div", "main");
document.body.append(menuParent, mainParent);

// exampleセレクト (ボタンは後で menuParent に追加されるので先頭に置く)
const exampleSelect = el("select", "example");
exampleSelect.append(el("option", "", "example"));
exampleSelect.firstChild.value = "";
for (const [file, label] of [
    ["prime.hf", "get-prime"],
    ["io15.hf", "io-counter"],
    ["print.hf", "print-string"],
    ["sub.hf", "sub"],
    ["mul.hf", "mul"],
    ["func.hf", "call-func"],
    ["dodge.hf", "dodge-game"],
    ["num-hit.hf", "num-hit"],
]) {
    const opt = el("option", "", label);
    opt.value = file;
    exampleSelect.append(opt);
}
menuParent.append(exampleSelect);

// メモリ表 (16x16、セルごとに16進入力 + ASCII入力)
const memoryTable = el("table", "memory");
const memoryBody = el("tbody");
memoryTable.append(memoryBody);
{
    const tr = el("tr");
    tr.append(el("th", "", "RAM"));
    for (let i = 0; i < 16; i++) tr.append(el("th", "", i.toString(16).toUpperCase().padStart(2, "0")));
    memoryBody.append(tr);
}
/** @type {[HTMLTableCellElement, HTMLInputElement, HTMLInputElement][]} */
const memoryCells = [];
for (let j = 0; j < 16; j++) {
    const tr = el("tr");
    tr.append(el("th", "", j.toString(16).toUpperCase() + "0"));
    for (let i = 0; i < 16; i++) {
        const addr = 16 * j + i;
        const td = el("td");
        const hex = el("input");
        const ascii = el("input");
        hex.type = ascii.type = "text";
        hex.addEventListener("focusin", () => {
            hex.select();
            focusMemory(cpu.memory[addr]); // そのセルの値をアドレスとして指す先を光らせる
        });
        ascii.addEventListener("focusin", () => ascii.select());
        hex.addEventListener("focusout", () => {
            cpu.memory[addr] = parseInt(hex.value, 16) || 0;
            updateMemory();
            save();
        });
        ascii.addEventListener("focusout", () => {
            if (!ascii.value || ascii.value === ".") return;
            cpu.memory[addr] = ascii.value.charCodeAt(0) || 0;
            updateMemory();
            save();
        });
        td.append(hex, ascii);
        tr.append(td);
        memoryCells[addr] = [td, hex, ascii];
    }
    memoryBody.append(tr);
}

function focusMemory(addr) {
    memoryBody.querySelector(".select")?.classList.remove("select");
    if (addr !== -1) memoryCells[addr][0].classList.add("select");
}
function stackFocus(addr) {
    memoryBody.querySelector(".stack")?.classList.remove("stack");
    if (addr >= 0 && addr < 256) memoryCells[addr][0].classList.add("stack");
}
function updateMemory() {
    for (let i = 0; i < 256; i++) {
        const v = cpu.memory[i];
        const [td, hex, ascii] = memoryCells[i];
        td.classList.toggle("using", v !== 0);
        const hexText = v.toString(16).padStart(2, "0").toUpperCase();
        if (hex.value !== hexText) hex.value = hexText;
        const asciiText = v >= 32 && v <= 126 ? String.fromCharCode(v) : ".";
        if (ascii.value !== asciiText) ascii.value = asciiText;
    }
}

// パラメータ表 (DTだけUI設定、他はcpu状態への読み書き)
const paramTable = el("table", "param");
const paramBody = el("tbody");
paramTable.append(paramBody);
const paramDefs = [
    { key: "DT", name: "実行遅延", get: () => delay, set: (v) => { delay = v; } },
    { key: "RC", name: "総実行数", get: () => cpu.rc, set: (v) => { cpu.rc = v; } },
    { key: "PC", name: "プログラムカウンタ", get: () => cpu.pc, set: (v) => { cpu.pc = v; focusAsm(v); } },
    { key: "ZF", name: "ゼロフラグ", get: () => cpu.zf, set: (v) => { cpu.zf = v; } },
    { key: "CF", name: "キャリーフラグ", get: () => cpu.cf, set: (v) => { cpu.cf = v; } },
    { key: "SP", name: "スタックポインタ", get: () => cpu.sp, set: (v) => { cpu.sp = v; stackFocus(v); } },
];
for (const def of paramDefs) {
    const tr = el("tr");
    const td = el("td");
    const input = el("input");
    input.type = "number";
    input.value = def.get();
    input.addEventListener("input", () => {
        def.set(Number(input.value) || 0);
        save();
    });
    def.input = input;
    td.append(input);
    tr.append(el("th", "", def.name), td);
    paramBody.append(tr);
}
function updateParams() {
    for (const def of paramDefs) def.input.value = def.get();
}

// asm表 (ヘッダ + 補完ドロップダウン、行は後で生成)
const asmTable = el("table", "asm");
const asmBody = el("tbody");
asmTable.append(asmBody);
const sug = el("div", "sug down");
sug.style.display = "none";
let sugTarget = null;
for (const op of R.OPS) {
    const item = el("div", "", op);
    item.addEventListener("pointerdown", () => {
        if (!sugTarget) return;
        sugTarget.value = op;
        const target = sugTarget;
        setTimeout(() => target.focus());
    });
    sug.append(item);
}
{
    const tr = el("tr");
    const thArg2 = el("th", "", "引数2");
    thArg2.append(sug);
    tr.append(el("th", "", "LINE"), el("th", "", "命令|ラベル"), el("th", "", "引数1"), thArg2);
    asmBody.append(tr);
}

// 出力・ログ
const textOutput = el("textarea", "output");
const textLog = el("textarea", "log");

// I/O表 (A/Bポート、IN/OUTチェックボックス)
function createIoTable(portName, className) {
    const table = el("table", "io " + className);
    const body = el("tbody");
    table.append(body);
    const head = el("tr");
    head.append(el("th", "", portName));
    for (let i = 0; i < 8; i++) head.append(el("th", "", "P" + portName + i));
    const inRow = el("tr");
    inRow.append(el("th", "", "IN"));
    const outRow = el("tr");
    outRow.append(el("th", "", "OUT"));
    const inputs = [], outputs = [];
    for (let i = 0; i < 8; i++) {
        const inTd = el("td");
        const inCh = el("input");
        inCh.type = "checkbox";
        inTd.append(inCh);
        inRow.append(inTd);
        inputs.push(inCh);

        const outTd = el("td");
        const outCh = el("input");
        outCh.type = "checkbox";
        outCh.readOnly = true;
        outCh.checked = true;
        outCh.addEventListener("click", (e) => e.preventDefault());
        outTd.append(outCh);
        outRow.append(outTd);
        outputs.push(outCh);
    }
    body.append(head, inRow, outRow);
    return { table, inputs, outputs };
}
const ioA = createIoTable("A", "ioa");
const ioB = createIoTable("B", "iob");
const ioInputs = [...ioA.inputs, ...ioB.inputs];   // PA0-7, PB0-7
const ioOutputs = [...ioA.outputs, ...ioB.outputs];

mainParent.append(memoryTable, paramTable, asmTable, textOutput, textLog, ioA.table, ioB.table);

/** I/Oチェックボックス <-> メモリ の同期 (変換自体は runner 側) */
function syncIO() {
    const outputs = R.syncIO(cpu.memory, ioInputs.map((ch) => ch.checked));
    outputs.forEach((on, i) => { ioOutputs[i].checked = on; });
}

// ---------------------------------------------------------------- asmエディタ

/** @type {[HTMLTableCellElement, HTMLTextAreaElement, HTMLTextAreaElement, HTMLTextAreaElement, HTMLTableRowElement][]} */
const asmCells = [];

function focusAsm(pos) {
    asmBody.querySelector(".select")?.classList.remove("select");
    if (pos !== -1 && asmCells[pos]) asmCells[pos][4].classList.add("select");
}
function fixLineNumbers() {
    asmCells.forEach((cells, i) => { cells[0].textContent = i; });
}

function createAsmRow(at, row = ["", "", ""]) {
    const tr = el("tr");
    const th = el("th", "", at);
    const inputs = [el("textarea"), el("textarea"), el("textarea")];
    const cells = [th, ...inputs, tr];
    inputs.forEach((input, type) => {
        input.value = row[type];
        input.addEventListener("keydown", (k) => onAsmKeydown(input, type, row, k));
        input.addEventListener("paste", (e) => onAsmPaste(row, e));
        input.addEventListener("input", () => onAsmUpdate(input, type, row, cells));
        input.addEventListener("focus", () => onAsmUpdate(input, type, row, cells));
    });
    inputs[0].addEventListener("input", () => suggest(inputs[0], inputs[0].parentElement));
    inputs[0].addEventListener("focusout", () => {
        sugTarget = null;
        sug.style.display = "none";
    });
    for (const input of inputs) {
        const td = el("td");
        td.append(input);
        tr.append(td);
    }
    tr.prepend(th);
    const reference = asmBody.children[at + 1]; // +1 はヘッダ行
    if (reference) asmBody.insertBefore(tr, reference);
    else asmBody.append(tr);
    asmCells.splice(at, 0, cells);
    asmOps.splice(at, 0, row);
    if (row[0] || row[1] || row[2]) {
        inputs.forEach((input, type) => onAsmUpdate(input, type, row, cells));
    }
}

function suggest(input, td) {
    sugTarget = input;
    td.append(sug);
    sug.style.display = "block";
    const i = R.OPS.findIndex((op) => op >= input.value);
    sug.scroll(0, (i === -1 ? R.OPS.length - 1 : i) * 27);
}

/** 入力の検証・色付け (判定材料は runner の OPS / OP_KIND / operandType) */
function onAsmUpdate(input, type, row, cells) {
    row[type] = input.value;
    save();
    if (!input.value) {
        input.className = "";
        return;
    }
    if (type !== 0) {
        if (R.REGEXP.cAscii.test(input.value)) input.className = "ascii";
        else if (R.REGEXP.cInt.test(input.value)) input.className = "int";
        else if (R.REGEXP.vPoint.test(input.value)) {
            focusMemory(parseInt(input.value.substring(1), 16));
            input.className = "point";
        } else if (R.REGEXP.var.test(input.value)) {
            focusMemory(parseInt(input.value, 16));
            input.className = "var";
        } else {
            const label = asmOps.findIndex((v) => v[0] === input.value + ":");
            input.className = label === -1 ? "wrong" : "label";
            if (label !== -1) focusAsm(label);
        }
        return;
    }
    // 命令欄: 種別に応じて引数欄の有効/無効と色を決める
    cells[1].disabled = cells[2].disabled = cells[3].disabled = false;
    const op = input.value;
    const wrong1 = (ok) => { if (!ok) cells[2].className = "wrong"; };
    const wrong2 = (ok) => { if (!ok) cells[3].className = "wrong"; };
    if (R.REGEXP.label.test(op)) {
        input.className = "label";
        cells[2].disabled = cells[3].disabled = true;
        row[1] = row[2] = "";
    } else if (R.OP_KIND.take0p.includes(op)) {
        input.className = "op";
        cells[2].disabled = cells[3].disabled = true;
        row[1] = row[2] = "";
    } else if (R.OP_KIND.take1l.includes(op)) {
        input.className = "op";
        cells[3].disabled = true;
        row[2] = "";
        wrong1(R.operandType(row[1]) === "notype");
    } else if (R.OP_KIND.take1p.includes(op)) {
        input.className = "op";
        cells[3].disabled = true;
        row[2] = "";
        wrong1(R.operandType(row[1]) === "p");
    } else if (R.OP_KIND.take1pORv.includes(op)) {
        input.className = "op";
        cells[3].disabled = true;
        row[2] = "";
        wrong1(["v", "p"].includes(R.operandType(row[1])));
    } else if (R.OP_KIND.take2p.includes(op)) {
        input.className = "op";
        wrong1(R.operandType(row[1]) === "p");
        wrong2(["v", "p"].includes(R.operandType(row[2])));
    } else if (R.OP_KIND.runnerOp.includes(op)) {
        input.className = "rop";
        wrong2(R.operandType(row[2]) === "p");
    } else {
        input.className = "wrong";
    }
}

function onAsmKeydown(input, type, row, k) {
    const pos = asmOps.indexOf(row);
    if (pos === -1) return;
    const focusCell = (p, t) => asmCells[p]?.[t + 1]?.focus();
    switch (k.code) {
        case "Enter":
            createAsmRow(pos + 1);
            fixLineNumbers();
            focusCell(pos + 1, type);
            k.preventDefault();
            break;
        case "ArrowDown":
            focusCell(pos + 1, type);
            k.preventDefault();
            break;
        case "ArrowUp":
            focusCell(pos - 1, type);
            k.preventDefault();
            break;
        case "ArrowRight":
        case "Space":
            if (input.selectionStart === input.value.length) {
                focusCell(pos, (type + 1) % 3);
                k.preventDefault();
            }
            break;
        case "ArrowLeft":
            if (input.selectionStart === 0) {
                focusCell(pos, (type + 2) % 3);
                k.preventDefault();
            }
            break;
        case "Backspace":
            if (type === 0 && input.value.length === 0 && asmOps.length !== 1) {
                asmBody.removeChild(asmCells[pos][4]);
                asmOps.splice(pos, 1);
                asmCells.splice(pos, 1);
                fixLineNumbers();
                focusCell(pos - 1, 0);
                save();
                k.preventDefault();
            } else if (input.value.length === 0) {
                focusCell(pos, type - 1);
                k.preventDefault();
            }
            break;
    }
}

function onAsmPaste(row, event) {
    const text = event.clipboardData.getData("text");
    if (!text.includes("\n")) return; // 1行なら通常の貼り付け
    event.preventDefault();
    const pos = asmOps.indexOf(row);
    if (pos === -1) return;
    const rows = R.parseAsmText(text);
    // 1行目は現在の行へ、2行目以降は新規行として挿入
    rows[0].forEach((v, type) => {
        asmCells[pos][type + 1].value = v;
        onAsmUpdate(asmCells[pos][type + 1], type, row, asmCells[pos]);
    });
    rows.slice(1).forEach((r, i) => createAsmRow(pos + 1 + i, r));
    fixLineNumbers();
    asmCells[pos + rows.length]?.[1].focus();
    save();
}

function clearAsm() {
    if (!confirm("本当にプログラムを消去しますか？")) return;
    for (const cells of asmCells) asmBody.removeChild(cells[4]);
    asmOps = [];
    asmCells.length = 0;
    createAsmRow(0);
    fixLineNumbers();
    save();
}

// 初期行を生成 (asmOps は createAsmRow が splice するのでコピーから)
{
    const initial = asmOps;
    asmOps = [];
    initial.forEach((row, i) => createAsmRow(i, row));
    fixLineNumbers();
}

// ---------------------------------------------------------------- 実行制御
// 遅延・UI更新・storage更新はここ。命令の意味は runner.step / runner.run。

function appendResult(result) {
    if (result.output) textOutput.value += result.output;
    if (result.logs.length) {
        logs = [...logs, ...result.logs].slice(-80);
        textLog.value = logs.join("\n");
    }
}

function refreshUI() {
    syncIO();
    updateMemory();
    updateParams();
    stackFocus(cpu.sp);
    focusAsm(cpu.pc);
    save();
}

function stepOnce() {
    syncIO();
    const result = R.step(cpu, asmOps);
    appendResult(result);
    refreshUI();
    return result;
}

function stopRun() {
    if (runTimer !== null) clearTimeout(runTimer);
    runTimer = null;
}

/**
 * 無遅延同期実行区間 (0x07 に 0x71 が書かれている間)。
 * RUN* と同じく遅延なしで回すが、I/O同期は各命令の前に行う。
 * UI/storage 更新は区間終了後にまとめて行う。
 * 0x00 が書かれて通常モードに戻るか、プログラム終了か、上限到達で抜ける。
 * 上限で抜けた場合は次の tick (遅延後) にまた区間へ入るので、STOP も効く。
 */
const FAST_STEP_LIMIT = 1_000_000;
function runFastSegment() {
    const labels = R.buildLabels(asmOps);
    let output = "";
    let logsBuf = [];
    let result = null;
    let steps = 0;
    while (cpu.fastMode && steps < FAST_STEP_LIMIT) {
        syncIO();
        result = R.step(cpu, asmOps, labels);
        output += result.output;
        logsBuf.push(...result.logs);
        if (logsBuf.length > 320) logsBuf = logsBuf.slice(-80);
        steps++;
        if (result.done) break;
    }
    if (cpu.fastMode && steps >= FAST_STEP_LIMIT) {
        logsBuf.push(`fast limit ${FAST_STEP_LIMIT.toLocaleString("en-US")}`);
    }
    appendResult({ output, logs: logsBuf });
    refreshUI();
    return result;
}

function startRun() {
    stopRun();
    const tick = () => {
        // マジックバイトが立っていれば無遅延区間へ、そうでなければ遅延付きで1命令。
        // 1命令でマジックバイトが立った場合も、そのまま区間へ入る
        let result;
        if (cpu.fastMode) {
            result = runFastSegment();
        } else {
            result = stepOnce();
            if (!result.done && cpu.fastMode) result = runFastSegment();
        }
        // pc が 0 に戻ったかではなく done で止める (0行目へジャンプする
        // プログラムでも止まらなくなる。従来は pc===0 で停止していた)
        runTimer = result.done ? null : setTimeout(tick, delay || 1);
    };
    runTimer = setTimeout(tick, delay || 1);
}

function runFast() {
    stopRun();
    syncIO();
    const result = R.run(cpu, asmOps);
    appendResult(result);
    refreshUI();
}

// ---------------------------------------------------------------- メニュー

function loadStateText(text) {
    const [vasm, vmemory, vparam] = text.split("\n");
    localStorage.setItem("asm", vasm);
    localStorage.setItem("memory", vmemory);
    localStorage.setItem("param", vparam);
    location.reload();
}

const openWindows = {};
function openPage(name, url) {
    if (!openWindows[name] || openWindows[name].closed) {
        openWindows[name] = open(url);
    }
    openWindows[name].focus();
}

const menus = [
    { name: "STEP", cb: () => { stopRun(); stepOnce(); } },
    { name: "RUN", cb: startRun },
    { name: "STOP", cb: stopRun },
    { name: "RUN*", cb: runFast },
    {
        name: "MCLR", cb: () => {
            stopRun();
            cpu.memory.fill(0); // fill は Proxy の trap を通らないので fastMode も明示的に戻す
            cpu.fastMode = false;
            cpu.pc = cpu.zf = cpu.cf = cpu.rc = 0;
            cpu.sp = 255;
            textLog.value = "";
            textOutput.value = "";
            logs = [];
            refreshUI();
        },
    },
    { name: "CCLR", cb: clearAsm },
    { name: "DOCS", cb: () => openPage("docs", "./docs.html?v=" + ASSET_VERSION) },
    { name: "C", cb: () => openPage("C", "./c.html?v=" + ASSET_VERSION) },
    { name: "GAME", cb: () => openPage("game", "./game/?v=" + ASSET_VERSION) },
    { name: "16BIT", cb: () => openPage("16bit", "./16bit/?v=" + ASSET_VERSION) },
    {
        name: "LOAD", cb: () => {
            const input = el("input");
            input.type = "file";
            input.accept = ".hf";
            input.onchange = () => {
                const file = input.files[0];
                if (file) file.text().then(loadStateText);
            };
            input.click();
        },
    },
    {
        name: "SAVE", cb: () => {
            save();
            const fnm = prompt("ファイル名", new Date().toLocaleString().replaceAll(/( |\/)/g, "_") + ".hf");
            if (!fnm) return;
            const data = [localStorage.getItem("asm"), localStorage.getItem("memory"), localStorage.getItem("param")].join("\n");
            const a = el("a");
            a.href = URL.createObjectURL(new Blob([data], { type: "text/plain" }));
            a.download = fnm;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        },
    },
    {
        name: "COPY", cb: () => {
            const ta = el("textarea");
            ta.textContent = asmOps.map((row) => row.join(",")).join("\n");
            document.body.append(ta);
            ta.select();
            document.execCommand("copy");
            ta.remove();
        },
    },
];
for (const menu of menus) {
    const bt = el("button", "", menu.name);
    bt.type = "button";
    bt.addEventListener("click", menu.cb);
    menuParent.append(bt);
}

exampleSelect.addEventListener("input", () => {
    if (!exampleSelect.value) return;
    if (!confirm("現在の内容を書き換えますか？")) {
        exampleSelect.value = "";
        return;
    }
    fetch("./example/" + exampleSelect.value + "?v=" + ASSET_VERSION)
        .then((r) => r.text())
        .then(loadStateText);
});

// ---------------------------------------------------------------- 外部操作API
// game/ など、iframeで埋め込んだ側から操作するための窓口。
// iframeにsandboxを付けなければ contentWindow.AsmEmu で触れる。

/** メモリを0クリアして指定アドレスだけ初期値を入れ、レジスタも初期化する */
function resetCpu(memory = {}, ui = true) {
    stopRun();
    cpu.memory.fill(0); // fill は Proxy の trap を通らないので fastMode は後で合わせる
    for (const [addr, value] of Object.entries(memory)) {
        cpu.memory[Number(addr)] = value;
    }
    cpu.pc = cpu.zf = cpu.cf = cpu.rc = 0;
    cpu.sp = 255;
    cpu.fastMode = cpu.memory[R.MAGIC_ADDR] === R.MAGIC_FAST;
    if (ui) refreshUI();
}

/** 現在のコードを無遅延で最後まで実行する (RUN*相当)。ui=falseで画面更新を省く */
function runSync(maxRc = 100_000, ui = true) {
    stopRun();
    syncIO();
    const result = R.run(cpu, asmOps, { maxRc });
    if (ui) {
        appendResult(result);
        refreshUI();
    }
    return result;
}

window.AsmEmu = {
    cpu,
    getAsm: () => asmOps.map((row) => [...row]),
    reset: resetCpu,
    runSync,
    refreshUI,
    stopRun,
};

// ---------------------------------------------------------------- 初期表示
refreshUI();
