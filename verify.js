// verify.js —— 从 index.html 提取核心计算引擎并验证（node verify.js）
"use strict";
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
const m = html.match(/<script id="core-model">([\s\S]*?)<\/script>/);
if (!m) { console.error("FAIL: core-model script not found"); process.exit(1); }
const mod = { exports: {} };
new Function("module", "window", m[1])(mod, {});
const core = mod.exports;

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log("  ✓ " + msg); }
  else { fail++; console.error("  ✗ FAIL: " + msg + (extra !== undefined ? "  got=" + JSON.stringify(extra) : "")); }
}

// ---------- 1. 预设完整性 ----------
console.log("[1] 预设");
const M = core.PRESET_MODELS["deepseek-v4.1-ultra-20t"];
const H = core.PRESET_MACHINES["A8"];
ok(M.L === 61 && M.d === 7168 && M.n_exp === 3712 && M.k_exp === 24, "20T 模型预设字段 (L=61,d=7168,n_exp=3712,k_exp=24)");
ok(H.mem_capacity_gb === 0.5 && H.TFLOPS === 3538 && H.VTFLOPS === 220 && H.MBW_TB === 40 && H.BW_GB === 560 && H.BW_RDMA_Gb === 4480, "A8 硬件预设字段 (500MB/3538TFLOPS/220VTFLOPS/40TB/s/BW560/RDMA4480)");
ok(H.D2H_H2D && H.D2H_H2D.BW_GB === 100, "A8 D2H/H2D=100GB/s");
ok(H.cards_per_host === 8 && H.inter_static === 2, "A8 其余参考 A6 (8卡/机, static=2)");

// ---------- 2. 量化 ----------
const q = { att_bs: 0.5, act_bs: 0.5, kv_bs: 0.5, exp_bs: 0.5, comm_bs: 1, main_kv_bs: 0.5, swa_kv_bs: 0.5 };
ok(core.QUANT_SCHEMES["w4a4c4"].weight === 0.5 && core.QUANT_SCHEMES["w4a4c4"].kv === 0.5, "w4a4c4 方案字节");

// ---------- 3. CSA2 模式 ----------
console.log("[2] CSA2 模式");
const pat = core.csa2Pattern(61, 30);
const cnt = { swa: 0, full: 0, reuse: 0, reindex: 0 };
pat.modes.forEach(x => cnt[x]++);
ok(pat.modes.length === 61 && pat.ratios.length === 61, "模式长度=L=61", pat.modes.length);
ok(cnt.swa === 2 && cnt.full === 6 && cnt.reindex === 7, "模式构成 (swa=2, full=6, reindex=7)", cnt);
const pat40 = core.csa2Pattern(40, 20);
const cnt40 = { swa: 0, full: 0, reuse: 0, reindex: 0 };
pat40.modes.forEach(x => cnt40[x]++);
ok(cnt40.swa === 2 && cnt40.full === 4 && cnt40.reindex === 4, "v4.1-flash 口径复现 (L=40: swa2/full4/reindex4)", cnt40);

// ---------- 4. 权重公式 ----------
console.log("[3] 权重");
const awl = core.v4AttWeightElemsPerLayer(M);
ok(awl.total === 317292568, "V4 attention 元素/层 = 317,292,568 (手工核算)", awl.total);
const w = core.weightBytes(M, q);
ok(w.paramsTotal > 19.5e12 && w.paramsTotal < 20.5e12, "20T 总参数 ≈ 20T", (w.paramsTotal / 1e12).toFixed(3) + "T");
ok(Math.abs(w.wA + w.wF - w.total) < 1, "A池+F池权重 = 总权重");
ok(w.routed / w.total > 0.99, "专家权重占比 >99% (AFD F池主导)", (w.routed / w.total * 100).toFixed(2) + "%");
console.log("    总参数 " + (w.paramsTotal / 1e12).toFixed(3) + "T, 权重 " + core.fmtMB(w.total) + " (A池 " + core.fmtMB(w.wA) + " / F池 " + core.fmtMB(w.wF) + ")");

// ---------- 5. KV ----------
console.log("[4] KV Cache");
const seq = 4096 + 512 + 1;
const kv = core.kvPerReq(M, q, seq);
ok(Math.abs(kv.mainBytes + kv.swaBytes + kv.idxBytes - kv.totalBytes) < 1, "KV 分项=总量");
ok(kv.totalBytes > 5e6 && kv.totalBytes < 9e6, "KV/请求 @4.6K ≈ 6-8MB (w4)", core.fmtMB(kv.totalBytes));
console.log("    KV/请求 = " + core.fmtMB(kv.totalBytes) + " (main " + core.fmtMB(kv.mainBytes) + " + swa " + core.fmtMB(kv.swaBytes) + " + idx " + core.fmtMB(kv.idxBytes) + ")");

// ---------- 6. AFD 模式端到端 ----------
console.log("[5] AFD 端到端 (默认配置)");
const hw = Object.assign({}, H, { TFLOPSeff: H.D.TFLOPSeff, VSeff: H.D.VSeff, MBW_TBeff: H.D.MBW_TBeff, intra_BWeff: H.D.intra_BWeff, inter_BWeff: H.D.inter_BWeff, static: 2, vstatic: 98.98 });
const load = { in: 4096, out: 512, b: 64 };
const deploy = { mode: "afd", tp_a: 8, pp_a: 61, dp: 1, ep_f: 384, pp_f: 61, es: 1, linkBW: 560, linkEff: 0.9, bufMult: 8 };
const r = core.computeAll(M, q, hw, load, deploy);
ok(r.cap.N_A === 488 && r.cap.N_F === 23424, "N_A=488 / N_F=23,424", { N_A: r.cap.N_A, N_F: r.cap.N_F });
ok(r.cap.usedA <= hw.mem_capacity_gb * 1e9, "A池每卡 ≤ 500MB", core.fmtMB(r.cap.usedA));
ok(r.cap.usedF <= hw.mem_capacity_gb * 1e9, "F池每卡 ≤ 500MB", core.fmtMB(r.cap.usedF));
ok(r.cap.minF > 20000 && r.cap.minF < 23000, "F池满载最小卡数 ≈ 2.2万", r.cap.minF);
ok(r.lat.total > 0 && r.lat.attTotal > 0 && r.lat.ffnTotal > 0 && r.lat.linkA > 0, "A/F/链路耗时均 > 0");
ok(Math.abs(r.lat.attTotal + r.lat.ffnTotal + r.lat.linkA - r.lat.total) < 1e-6, "A+F+链路 = TPOT");
ok(r.warnings.length === 0 || (r.effective && r.effective.clamped), "默认(full回退)配置: 无警告或有钳制说明", r.warnings);
ok(r.effective && r.effective.B === 49 && r.effective.clamped, "B=64 被F池激活空间钳制 → 实际 B=49（显存约束计算）", r.effective && r.effective.B);
ok(r.warnings.some(x=>/batch/.test(x)), "钳制警告给出实际使用的 batch");
ok(r.cap.maxSeqFull > 100000, "全驻单卡可容纳序列长度 >100K tokens", r.cap.maxSeqFull);
ok(r.cap.maxBFull > 1000, "全驻最大并发 >1000 @短seq", r.cap.maxBFull);
console.log("    A池/卡 " + core.fmtMB(r.cap.usedA) + " (KV " + core.fmtMB(r.cap.kvPerA) + ") / F池/卡 " + core.fmtMB(r.cap.usedF));
console.log("    TPOT=" + (r.lat.total / 1000).toFixed(2) + "ms = A " + (r.lat.attTotal / 1000).toFixed(2) + " + F " + (r.lat.ffnTotal / 1000).toFixed(2) + " + link " + (r.lat.linkA / 1000).toFixed(2));
console.log("    分项µs: attC=" + r.lat.attCompute.toFixed(1) + " kvF=" + r.lat.kvFetch.toFixed(1) + " attW=" + r.lat.attWfetch.toFixed(1) + " expC=" + r.lat.expertCompute.toFixed(1) + " ffnW=" + r.lat.ffnWfetch.toFixed(1) + " commA=" + r.lat.commA.toFixed(1) + " commF=" + r.lat.commF.toFixed(1) + " vecA=" + r.lat.vecA.toFixed(1) + " vecF=" + r.lat.vecF.toFixed(1));

// 向量静态时延置零(模拟确定性调度): TPOT 应显著下降
const hw2 = Object.assign({}, hw, { vstatic: 0 });
const r2 = core.computeAll(M, q, hw2, load, deploy);
ok(r2.lat.total < r.lat.total * 0.5, "vstatic=0 (编译期静态调度) 时 TPOT 减半以上", (r2.lat.total / 1000).toFixed(2) + "ms vs " + (r.lat.total / 1000).toFixed(2) + "ms");

// ---------- 7. 整体模式 ----------
console.log("[6] 整体模式 (对照)");
const dInt = { mode: "int", tp: 8, pp: 61, ep: 384, es: 1, bufMult: 8 };
const ri = core.computeAll(M, q, hw, load, dInt);
ok(ri.lat.total > 0 && ri.cap.used > 0, "整体模式可计算");
ok(ri.cap.N === 8 * 61 * 384, "整体模式卡数=TP×PP×EP", ri.cap.N);
console.log("    每卡 " + core.fmtMB(ri.cap.used) + " / TPOT " + (ri.lat.total / 1000).toFixed(2) + "ms");

// ---------- 8. v4.1-flash 对照模型 ----------
console.log("[7] v4.1-flash 对照 (552B)");
const F = core.PRESET_MODELS["deepseek-v4.1-flash"];
const wF = core.weightBytes(F, q);
ok(wF.paramsTotal > 5.2e11 && wF.paramsTotal < 5.8e11, "v4.1-flash 参数 ≈ 552B", (wF.paramsTotal / 1e9).toFixed(1) + "B");
const rf = core.computeAll(F, q, hw, load, deploy);
ok(rf.lat.total > 0 && rf.cap.usedF <= hw.mem_capacity_gb * 1e9, "flash@A8 AFD 可运行");

// ---------- 8. 稀疏 KV offload (docs/D实例稀疏KV_offload 口径) ----------
console.log("[8] 稀疏 KV offload");
const spCfg = { buf: 10240, ratio: 0.1, bw: 100, eff: 0.6, fixed: 30, mask: 0.5 };
const dsp = Object.assign({}, deploy, { kvoff: "sparse", sp: spCfg });
// 8a 短序列 (seq < buffer=10240): 驻留=全驻, 仅付重载开销
const rs = core.computeAll(M, q, hw, load, dsp);
ok(rs.sparse.mode === "sparse" && rs.sparse.kvResidentPerReq === rs.sparse.kvFullPerReq, "短序列(4.6K<10240): SRAM驻留=全驻（对照 docs: V4.1 短序列无收益）");
// buffer 生效性: 调小 buffer(<seq) → 驻留/重载量/最大并发同步变化
const dspB2 = Object.assign({}, dsp, { sp: Object.assign({}, spCfg, { buf: 2048 }) });
const rb2 = core.computeAll(M, q, hw, load, dspB2);
ok(rb2.sparse.kvResidentPerReq < rs.sparse.kvResidentPerReq, "buffer=2048(<seq): SRAM驻留随 buffer 缩小（buffer 参数生效）", core.fmtMB(rb2.sparse.kvResidentPerReq));
ok(rb2.sparse.kvReloadBytes < rs.sparse.kvReloadBytes, "重载量随 buffer 缩小（0.1×KV(buffer)）");
ok(rb2.cap.maxBSparse > rs.cap.maxBSparse, "A池最大并发(稀疏口径)随 buffer 缩小而放大", rb2.cap.maxBSparse + " vs " + rs.cap.maxBSparse);
ok(rb2.sparse.bufferTokens === 2048, "生效 buffer = min(seq, buffer) = 2048", rb2.sparse.bufferTokens);
ok(rs.sparse.kvReloadUs > 30 * 61, "重载开销>0 且含 fixed 30µs×61=1.83ms 项", rs.sparse.kvReloadUs.toFixed(0) + "µs");
ok(rs.lat.kvReload === rs.sparse.kvReloadUs, "重载项计入 A 侧耗时");
ok(Math.abs(rs.lat.attTotal + rs.lat.ffnTotal + rs.lat.linkA - rs.lat.total) < 1e-6, "A+F+链路=TPOT（含重载）");
// 8b 长序列 100K + 大 batch: 密度倍数兑现, sparse 解容量危机
const loadL = { in: 100000, out: 512, b: 512 };
const rlFull = core.computeAll(M, q, hw, loadL, deploy);
ok(rlFull.effective.clamped && rlFull.effective.B < 512, "B=512@100K 全驻: 钳制生效（显存约束）", "B_eff=" + rlFull.effective.B);
ok(rlFull.effective.notes.length > 0 && rlFull.warnings.length > 0, "钳制给出实际使用值与警告");
ok(rlFull.cap.usedA <= hw.mem_capacity_gb * 1e9, "钳制后 A池每卡恢复 ≤500MB", core.fmtMB(rlFull.cap.usedA));
// 约束主导切换: EP_F=2048 → F池容量放大, A池KV成为主导约束
const dEp = Object.assign({}, deploy, { ep_f: 2048 });
const rlA = core.computeAll(M, q, hw, loadL, dEp);
ok(rlA.effective.constraint === "A池KV容量" && rlA.effective.B > 100 && rlA.effective.B < 512, "EP_F=2048: A池KV成为主导约束（B_eff≈235）", { B: rlA.effective.B, c: rlA.effective.constraint });
const rlAs = core.computeAll(M, q, hw, loadL, Object.assign({}, dEp, { kvoff: "sparse", sp: spCfg }));
ok(!rlAs.effective.clamped && rlAs.effective.B === 512, "EP_F=2048+sparse: B=512 无需钳制（密度换并发兑现）", rlAs.effective);
// 序列长度钳制: 全驻 B=1 @50M token → 单请求 KV/卡(≈918MB) 超容 → 收缩 seq
const load2M = { in: 50000000, out: 512, b: 1 };
const rSeq = core.computeAll(M, q, hw, load2M, deploy);
ok(rSeq.effective.S < 50000513 && rSeq.effective.S > 1000000 && rSeq.effective.B === 1, "全驻 B=1@50M: seq 被钳制到单卡可容纳长度（S_eff=" + rSeq.effective.S + "）", rSeq.effective.S);
ok(rSeq.effective.notes.some(x=>/序列长度/.test(x)), "seq 钳制说明出现在实际值记录中");
const rlSparse = core.computeAll(M, q, hw, loadL, dsp);
ok(rlSparse.sparse.kvResidentPerReq < rlSparse.sparse.kvFullPerReq, "长序列(100K): 驻留<全量");
ok(rlSparse.sparse.density > 5, "密度倍数>5×（docs 口径: 密度换并发）", rlSparse.sparse.density.toFixed(1) + "×");
ok(rlSparse.cap.usedA <= hw.mem_capacity_gb * 1e9, "B=512@100K sparse: A池容量恢复可行", core.fmtMB(rlSparse.cap.usedA));
console.log("    @100K: 全驻/req " + core.fmtMB(rlFull.sparse.kvFullPerReq) + " → sparse驻留/req " + core.fmtMB(rlSparse.sparse.kvResidentPerReq) + "（密度 " + rlSparse.sparse.density.toFixed(1) + "×）; 重载 raw=" + rlSparse.sparse.kvReloadRawUs.toFixed(0) + "µs 计入=" + rlSparse.sparse.kvReloadUs.toFixed(0) + "µs");

// ---------- 9. F 池专家数与并行 token 容量 ----------
console.log("[9] F池专家与token容量");
// UI 默认口径: 输入 128K(131072) + sparse
const loadUI = { in: 131072, out: 512, b: 64 };
const rui = core.computeAll(M, q, hw, loadUI, dsp);
ok(rui.sparse.mode === "sparse" && rui.sparse.kvResidentPerReq < rui.sparse.kvFullPerReq, "UI默认@128K sparse: 驻留=min(131584,10240)<全量（buffer 主导）");
ok(rui.sparse.density > 9, "UI默认@128K: 密度倍数>9×（长序列 sparse 价值场景）", rui.sparse.density.toFixed(1) + "×");
ok(rui.effective.B === 49, "UI默认: B 仍被 F池激活空间钳制为 49", rui.effective.B);
ok(rui.sparse.bufferTokens === 10240, "生效 buffer=10240（seq>buffer 封顶）", rui.sparse.bufferTokens);
console.log("    UI默认@128K: 全驻/req " + core.fmtMB(rui.sparse.kvFullPerReq) + " → 驻留/req " + core.fmtMB(rui.sparse.kvResidentPerReq) + "（密度 " + rui.sparse.density.toFixed(1) + "×）");
ok(r.cap.layersPerCard === 1, "PP_F=61 → 每卡 1 层");
ok(r.cap.routedExpPerCard === 10 && r.cap.sharedExpPerCard === 1, "每卡专家 = 10 路由 + 1 共享 (ceil(3712/384)=10)", { routed: r.cap.routedExpPerCard, shared: r.cap.sharedExpPerCard });
ok(r.cap.actBytesPerToken === 2 * 24 * 4096 * 0.5 + 2 * 7168 * 0.5, "激活空间/token = 105,472B (2×k×D×act + 2×d×act)", r.cap.actBytesPerToken);
ok(r.cap.maxTokensPerCard > 0, "每卡并行 token 容量 > 0", r.cap.maxTokensPerCard);
ok(r.cap.maxTokensTotal === r.cap.maxTokensPerCard * r.cap.N_F, "F池总并行容量 = 每卡×N_F");
console.log("    F池静态 " + core.fmtMB(r.cap.staticF) + "/卡（权重装载 " + (r.cap.staticF / (hw.mem_capacity_gb * 1e9) * 100).toFixed(1) + "%）→ 并行 " + r.cap.maxTokensPerCard + " token/卡 × " + r.cap.N_F.toLocaleString() + " 卡");

console.log("\n========== 结果: " + pass + " 通过, " + fail + " 失败 ==========");
process.exit(fail ? 1 : 0);
