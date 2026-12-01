# A8 AF 快速建模分析器（af_model_analyzer）

> **定位**：面向 SRAM 型硬件（预置 **A8**：500MB/卡 · 40TB/s · **3538 FP16 TFLOPS · 220 VTFLOPS** · BW 560GB/s · RDMA 4480Gb/s · D2H/H2D 100GB/s）的快速建模工具，聚焦四件事：
> 1. **显存容量分析**——预置模型 **DeepSeek-V4.1-Ultra-20T** 在 500MB/卡上"怎么放下"（每卡权重/KV/激活占用分解 + 满载最小卡数 + 最大并发）；
> 2. **Decode 阶段 Attn/FFN 耗时估算**——支持 **AF 分离模式**（A 池=Attention+KV，F 池=MoE/FFN），分别给出 A/F 两侧的显存与耗时，及 AF 链路传输时间；
> 3. **A 池稀疏 KV offload**（口径移植自 `docs/D实例稀疏KV_offload吞吐分析报告_v2.md` 与工具 sparse 模式）：SRAM 仅驻 min(seq, buffer) 的压缩 KV、全量下沉 DDR，每步重载开销计入 A 侧时延（不考虑投机与 SLO）；
> 4. **F 池并行 token 容量**：每卡专家数（路由+共享）× 激活空间 → 每卡/F 池可同时处理的 token 数。
>
> 形态为**单个自包含 HTML**（无前后端、无依赖）：浏览器直接打开 `index.html` 即用。

## 使用

```
浏览器打开:  af_model_analyzer/index.html        （推荐 Chrome/Edge）
引擎验证:    node af_model_analyzer/verify.js     （81 项断言，全部通过）
渲染验证:    node af_model_analyzer/test_render_int.js （mock DOM 实测模式切换渲染）
默认结果:    node af_model_analyzer/dump_default.js  （打印当前默认配置的完整计算结果）
MFU分析:     node af_model_analyzer/mfu_analysis.js （B=32/16/8 的 MFU 变化 + TPOT 分解 + what-if 杠杆推演）
MFU上限:     node af_model_analyzer/mfu_ceiling.js  （各部署形态的 MFU 理论天花板 + 逐项开销分解）
SRAM读验证:  node af_model_analyzer/verify_ffnWfetch.js （流式下 ffnWfetch 按驻留专家数计算的精确验证）
```

**默认配置**（2026-11-30 按需求调整）：**整体模式** TP32+PP1+DP8+EP256+ES1（ES×EP=256=TP×DP ✓ 守恒）、B=32、**稀疏 KV offload 开启**（buffer=10240）、**专家权重卸载（层流式）开启**、**共享专家 n_shared=0**、输入 128K、量化 w4a4c4。

默认结果：N=256 卡（32 卡/副本×8 副本）、每卡 used=459MB/500MB、TPOT=268ms（FFN 258ms 主导——专家加载 248ms + 部分加载 2/15 → ×7.50 放大）、sparse KV 密度 11.1×、TPS=119 tok/s。**部分加载触发**：单层需 15 个路由专家（660MB），可用仅容 2 个——需增大 EP（摊薄单卡专家）或减小 k_exp。

界面：左侧配置（模型/硬件/量化/负载/部署），右侧结果（KPI 卡片、容量分析表、TPOT 分解表+堆叠条形图、警告与结构判读）。**所有输入（含稀疏 buffer 等参数）修改即实时重算**；"建议配置"按钮自动给出满足容量的 AF 切分（F 池按单专家大小凑 EP、A 池预留 KV 空间的 TP_A）。

**A 池最大并发**：单实例 A 池在当前 seq 下可同时服务的请求数（batch）上限，由 A 池 KV 容量决定——`maxB = ⌊(卡容量×0.95 − 权重小计/卡 − 激活/卡) ÷ (每请求 KV 驻留 ÷ PP_A)⌋`（V4 MQA：KV 不被 TP 切分、仅被 PP_A 摊薄，并发随 PP_A 线性放大）；全驻口径用 KV(seq)、稀疏口径用 KV(min(seq,buffer))。**A 实例并发与 B_ffn**（2026-12-01 四次修正·权重优先）：A 实例 `B = min(配置 B, A池并发上限)`——A池并发由 KV 容量决定（全驻/稀疏两口径），无 F 池钳制。**B_ffn 公式（权重优先）**：
```
① 部分加载判定(纯权重口径):  kAvail = ⌊(卡容量×0.95 − 共享 − Router) ÷ 单专家字节⌋
                               kLoaded = min(kNeed, kAvail)   [kNeed=⌈n_exp/EP⌉]
② 权重最终占用:              staticF = kLoaded×单专家字节 + 共享 + Router
③ B_ffn = maxTokensPerCard = ⌊(卡容量×0.95 − staticF) ÷ 每token激活字节⌋
```
专家权重优先占用空间（不与激活竞争），剩余空间用于 token 激活——B_ffn 与 maxTokensPerCard **严格一致**（同一公式）。默认 AFD（EP_F=384）：staticF=425.8MB < 475MB → 不触发部分加载，B_ffn=466，actPerF=49.1MB；EP_F=128 时 kNeed=29 超容 → 截断 10/29，staticF=440.5MB，B_ffn=327。FFN 的激活空间与 TPOT 均按 B_ffn 计（非配置 batch）。容量表每项含占卡容量百分比、池总量与余量；KV 行标注 `驻留=min(seq, buffer)` 的生效值（seq≤buffer 时调大 buffer 不改变 SRAM 占用、只放大每步重载量——短序列 sparse 无收益的 docs 结论）。

## 预置模型：DeepSeek-V4.1-Ultra-20T

以 **V4.1-Flash 架构**（CED 编码器-解码器 + CSA2 逐层模式 + FP4 主 KV / FP8 SWA KV + indexer top-512）为基，按 **V4-Ultra 的扩展方式**放大（V4-Ultra 相对 V4-Pro：n_exp 384→1792、h_moe_inter 3072→4096、k_exp→24、d/L/dc/Hq 保持 Ultra 档）：

| 项 | V4.1-Flash（基） | **V4.1-Ultra-20T（本工具）** | V4-Ultra（参照） |
| --- | --- | --- | --- |
| L / d / Hq | 40 / 5120 / 64 | **61 / 7168 / 128** | 61 / 7168 / 128 |
| n_exp / k_exp / h_moe_inter | 384 / 6 / 2304 | **3712 / 24 / 4096** | 1792 / 24 / 4096 |
| dc / head_dim / o_groups / o_lora | 1280 / 512 / 8 / 1024 | **1536 / 512 / 16 / 1024** | 1536 / 512 / 16 / 1024 |
| CED / CSA2 / index_topk | 20+20 / v4.1 模式 / 512 | **30+31 / v4.1 模式外推 / 512** | 无 CED（CSA/HCA） |
| 总参数 | 552B | **19.97T ≈ 20T** | ~9.7T |

参数账（w4a4c4 口径）：路由专家 19.94T + 共享 5.4B + attention 19.4B + router 1.6B + embedding 0.9B ≈ **19.97T**；权重总量 ≈ **9,986 GB**，其中专家占 **99.9%**（AFD F 池主导）。CSA2 逐层模式按 v4.1 的 40 层模式（swa×2 + full/reuse 块 + reindex×4 循环）外推到 61 层：swa=2、full=6、reindex=7、reuse=46。

## 预置硬件：A8（SRAM 型）

| 字段 | 值 | 说明 |
| --- | --- | --- |
| mem_capacity_gb | **0.5**（500MB/卡） | 片上 SRAM 型（参照 LPU 500MB/片） |
| TFLOPS / VTFLOPS | **3538 / 220** | FP16 矩阵 / 向量算力（2026-11-30 按需求翻倍：1769→3538、110→220） |
| MBW_TB | **40** | 访存带宽 40TB/s |
| BW_GB / BW_RDMA_Gb | **560 / 4480** | 卡间 / RDMA 带宽 |
| D2H_H2D | **100GB/s**（BWeff 0.5） | 与片外交换 |
| 其余字段 | 参考 A6-960-1 | 8 卡/机、HCCS、inter/intra_static=2、P/D 效率表 |

Decode 侧使用 D 效率组（TFLOPSeff 0.7 / VSeff 0.7 / MBW_TBeff 0.7 / inter·intra_BWeff 0.9）。

## 量化：w4a4c4（默认）

权重/激活/KV/Expert 全部 0.5B；计算倍数 = 2/byte（w4→4×FP16 算力，工具口径）。选 "none" 保留 V4.1 原生混合精度（att FP8 / expert FP4 / 主KV FP4 / SWA KV FP8）。

## AF 分离模式语义（对应 LPU 调研的 AFD 形态）

- **A 池（N_A = TP_A × PP_A）**：承载 attention 权重 + embedding + **全部 KV Cache**（V4 为 MQA：KV 不被 TP 切分、仅被 PP_A 切分并随 batch 线性增长——A 池容量决定最大并发）；
- **F 池（N_F = PP_F × ES × EP_F）**：承载路由/共享专家权重 + router，**与上下文长度、并发数完全无关**（"驻留集与上下文解耦"）——F 池规模由模型结构唯一决定；
- **AF 链路**：每层每 token 双向交换激活（A→F 输入 hidden、F→A 输出 hidden），链路字节数 = L × 2 × B × d × act_bs，除以链路带宽（默认 560GB/s × 0.9）；
- TPOT = A 侧耗时 + F 侧耗时 + 链路耗时（串行相加，与主工具"逐项相加"口径一致）。

## 整体模式（真整合对照，含 DP）

- **实例卡数 N = TP×PP×DP**；**单卡同时驻 attention 切片（÷TP×PP，DP 间复制）与 FFN 专家切片（÷PP×ES×EP）**——专家切分度自动归一 **ES×EP = TP×DP**（对齐主工具 EP=DP×TP 口径：专家摊到每 stage 全部 TP×DP 卡，`N×每卡路由专家 = 总量` 守恒，有验证断言）；不一致时归一并提示；
- **DP 语义**：数据并行副本——attention/embed 随 DP 复制（N×每卡 attention = 总量×DP）、共享专家在 EP rank 间复制（不被 EP 切分，工具口径）、batch 按 DP 摊薄（每副本 B/DP，TPOT 按副本口径计算、实例吞吐 = B/TPOT）、KV 随 B/DP 缩小；
- **FFN token 口径**（2026-12-01 修正）：整体模式 FFN token = **`Bdp×DP×k_exp`**（总 token-expert 对，B=32→768），传入 `ffnComputeFlops(m, ffnTokens, k_exp, epc)`（dp=k_exp → 内部 tokens=B，expert=6×(B×k_exp/epc)×d×D×L）；**每卡 FFN token = ffnTokens/epc**（768/256=3 对/卡）；**FFN 激活 = 每卡token×(2×h_moe_inter+2×d)×act_bs**（0.034MB/卡），计入总占用。EP all2all 通信数据同步用 B（总）而非 Bdp。修正后 expert FLOPs 按 B=32（全副本）计，较修正前（Bdp=4）增大 DP=8 倍——修正了"权重跨 DP 共享但计算仅用本副本 token"的口径不一致；
- **关键对照结论（已验证）**：DP=1 时 20T@A8 整合**不可行**（TP≤Hq=128、PP≤L=61 → 每卡 FFN ≥1.28GB）；**DP≥3 后专家摊薄可行**（默认 DP=4：N=31,232 卡、每卡 ~366MB——与 AFD F 池 EP=384×PP=61 同构）；DP 的代价 = attention×DP 复制 + 副本 batch 摊薄。

## F 池专家权重卸载（层流式 + **部分加载**，两种部署模式通用）

配置在"部署"卡片内、模式选择之后（<b>AF 分离与整体模式共用同一组配置</b>）：分段按钮"③ 专家权重驻留 / ④ 专家权重卸载（层流式）"，参数：加载带宽（默认 100GB/s）、带宽效率（0.8）、掩盖率（0.5）；**无固定开销、无 buffer**（按指定口径）。

- **语义**：SRAM 仅驻**当前层**专家权重（每卡 1 层），其余层放 DDR、每步按层轮转加载 (L/PP−1) 层；PP=L 时退化为驻留（加载量 0）；
- **流式下专家权重 SRAM 读（2026-12-01 修正）**：整体模式流式时 `ffnWfetch` 按**实际驻留专家数（kLoaded）**计算，而非单卡全部分配数（nExpPerRank）——仅读当前驻留 1 层的 kLoaded 个专家权重（其余层走 DDR expertLoad），且访存项**不再乘部分加载放大比**（计算项仍乘 ffnRatio）：默认配置下 ffnWfetch 从 1.44ms（驻留全量）降至 0.003ms（kLoaded=2, 1 层）；
- **部分加载策略（新增）**：若单层专家权重超出可用显存（扣除激活/attention/KV 后），**仅加载能容纳的专家数**（如需 10 个只加载 8 个），并给出明确警告——"单层需 X 个路由专家，可用显存仅容 Y 个，每步仅完成 Y/X 的专家路由计算，其余 token-expert 对延迟至后续轮次，FFN 侧耗时 ×X/Y"。容量表新增红色行"⚠ 专家部分加载"（需求数/加载数/放大比）；0 个都放不下时给出 ❌ 提示（需增大 EP 或 DP）；
- **显存影响**：F 池/单卡静态驻留按 1 层 + 部分截断计；F 池最小卡数降至单层口径（~364 卡/层），token 容量随释放空间放大；
- **时延影响**：每步每卡加载量 = (L/PP−1)×(截断后每层驻留)，耗时 = 加载量/(带宽×效率)×(1−掩盖率)，计入 FFN 侧（"专家权重加载(DDR)"条目）；部分加载时 FFN 侧（计算+访存+加载）整体 × 需求/加载比；
- 调研对照：Cerebras MemoryX 权重逐层流式 / "以带宽换容量"路线。

## A 池稀疏 KV offload（docs 口径，不考虑投机与 SLO；默认开启；**两种部署模式通用**）

配置在"部署"卡片内的分段按钮（① KV 全驻 SRAM / ② 稀疏 KV offload【默认】），参数：Buffer tokens/层（默认 10240，层间不共享）、重载比例（10%）、重载带宽（默认 100GB/s=A8 D2H，效率 0.6）、固定开销（30µs/层）、掩盖率（默认 0.5；=1.0 即工具默认"完全被计算掩盖"）。

- **显存影响**：SRAM 驻留 = kvPerReq(**min(seq, buffer)**) 的压缩 KV（w4）；全量 KV 下沉 DDR（不占 SRAM）；容量表给出"全驻可容纳序列长度（单卡 KV）"与"A池最大并发（全驻/稀疏驻留）"两个口径；
- **时延影响**：每步额外 = fixed×L + B×[ratio×KV(buffer)]/(带宽×效率)×(1−掩盖率)，计入 A 侧耗时（"A侧·KV稀疏重载"条目）；
- **显存约束钳制**：配置的 seq/B 超出显存约束时**按最大约束值计算**（A 池 KV 容量 → 收缩 batch，全驻单请求放不下 → 收缩 seq；F 池激活空间 → 收缩 batch），TPOT 分解表给出"实际计算使用的 seq/B（vs 配置值）"，KPI 卡片与警告同步显示；
- **验证结论**（与 docs 报告互证）：短序列（seq≤10240）驻留=全驻、仅付重载开销——对照 docs "V4.1-Flash 短序列 sparse 增益 0.99×（无收益）"；长序列 B=512@100K：全驻需钳制 B，sparse 驻留 13.5MB/请求（**密度 8.5×**）使 B=512 无需钳制（EP_F 放大后），重载 raw 1.1ms/计入 2.4ms；全驻 B=1@50M 触发 seq 钳制（S_eff≈24.7M tokens）。

## F 池专家数与并行 token 容量

- **每卡专家数** = ceil(n_exp/EP_F)×每卡层数(ceil(L/PP_F)) 个路由专家 + n_shared×每卡层数 个共享专家（默认 EP_F=384、PP_F=61：**10 路由 + 1 共享**，共享专家不被 EP 切分仅 ÷PP×ES——44MB/卡）；
- **激活空间口径**（推断）：每 token = 2×k_exp×h_moe_inter×act_bs（SwiGLU gate/up 中间张量）+ 2×d×act_bs（输入/输出）= 24×4096×0.5×2+7168×1 ≈ **105KB/token**；
- **并行 token 容量** = floor((卡容量×0.95 − 静态权重)/激活per token)：默认 94% 装载下仅 **49 token/卡**（F 池总 49×23,424≈115 万 token）——**权重装载密度与激活容量互斥**，若需更大并行需增大 EP_F 降装载（界面分析区给出该判读与 ⚠ 提示）。

## 默认配置下的验证结果（node verify.js，81/81 通过）

| 指标 | 数值 |
| --- | --- |
| 总参数 / 权重 | 19.97T / 9,986 GB（A 池 10.1GB + F 池 9,976GB） |
| KV/请求 @4.6K token (w4) | 7.2MB（主 4.1 + SWA 2.0 + indexer 1.0） |
| AFD：N_A / N_F | 488（TP_A=8×PP_A=61）/ 23,424（PP_F=61×EP_F=384） |
| AFD：A 池/卡 / F 池/卡 | 30.1MB（KV 7.5MB）/ 472.9MB |
| F 池满载最小卡数 | ≈22,178（9,976GB ÷ 450MB）——**"以片换容量"系数 ≈2 万×**（对照 LPU：70B≈576 片≈350×） |
| TPOT（B=49，钳制后） | 7.97ms = A 3.63 + F 4.30 + 链路 0.04 |
| 耗时结构 | 向量静态 6.04ms（98.98µs×61，A 系标定）> 通信 1.86ms > 专家权重访存 17.7µs（484MB/步 @40TB/s 仅 17µs——SRAM 带宽使访存项几乎消失）> 计算 ~0.7µs（**TFLOPS 3538 下计算项进一步减半至亚微秒级，TPOT 仅降 0.02ms——印证 SRAM 型硬件 decode 瓶颈在向量/通信开销而非算力**） |
| vstatic=0（模拟编译期静态调度） | TPOT < 4ms（减半以上）——呼应 LPU 调研"kernel 边界开销消除" |

## 计算口径（移植与偏离说明）

**严格移植自本仓库工具**（`llm_memory_calculator.py` / `pd_latency_estimator.py`）：
- V4 attention 权重结构（W_DQ/W_UQ/W_KV/W_Z/indexer/分组输出投影/mHC，`calc_v4_weight_mem_gb`）；
- MoE 权重 = 3·d·h_moe_inter·(n_exp + n_shared)，切分分母 pp·es·ep / pp·es；
- CSA2 KV 存储（swa/full/reuse/reindex 逐层口径，indexer keys 仅 full 层，`calc_v4_kvcache_per_req_per_card_gb`）；KV 读取（main 仅 full 层、swa 每层、index_topk 封顶，`calc_v4_decode_fetch_bytes`）；
- PA 计算量（`calc_v4_decode_compute_flops`：投影 + indexer（仅 full/reindex 层）+ PA=4·tokens·(Hq/tp)·ckl·head_dim，ckl 被 topk 封顶）；
- FFN 计算/访存（`calc_ffn_compute_flops` / `calc_ffn_fetch_bytes`，weight-stationary：每步读本 rank 全部驻留专家权重；router 归 attention 精度）；
- 向量算子（`calc_vector_latency_us` GQA 分支：norm×2/rope/topk/swiglu + 静态 98.98µs/层）；
- 逐项相加：TPOT = compute + fetch + comm + vector（"decode 是 memory-bound，计算和访存相加"）。

**简化/新增口径（推断，使用时知悉）**：
1. **通信为简化模型**：allreduce/all2all = 环形带宽项（2(n−1)/n·data / 有效带宽）+ 树形静态跳数（static×⌈log2 n⌉，大 EP 不按 (n−1) 线性计）；sendrecv = data/BW + static。未实现工具的 double_ring/hierarchical 策略细节；
2. **共享专家计算量为本工具新增**（原工具 `calc_ffn_compute_flops` 未计入共享专家，仅 fetch 计入）；
3. **AF 链路 = 每层双向 B·d·act_bs**（调研 AFD 语义）；A/F 侧向量开销按 5:5 粗分（norm/rope vs topk/swiglu）；
4. **激活/缓冲**：A 池 = B·d·act·系数；F 池 = B×(2·k·D·act + 2·d·act)（SwiGLU 中间张量口径）；
5. **向量静态时延可调**（默认 98.98µs/层 = 工具 A 系标定）：置 0 可模拟"编译期静态调度"架构（LPU 调研结论：kernel 边界开销→0）；
6. **整体（对照）模式**按正交网格计卡数 N = TP×PP×ES×EP：工具每卡公式（attention÷(TP·PP)、专家÷(PP·ES·EP)）的天然推论是 attention 在 EP/ES 维复制驻留——该公式学本身即"AF 分离式"布局（attention 卡与专家卡分离），同池部署需把 EP 限制在 TP 域内（此时以每卡占用公式做容量校验即可，卡数按实际拓扑计）；
7. **稀疏 KV offload**：口径移植自工具 sparse 模式（fixed 30µs/层、ratio×KV(buffer)、100GB/s×60%、掩盖率）与 docs 报告（Buffer=10240/层不共享、密度倍数）；SRAM 驻留取 min(seq, buffer)（物理一致化：短序列退化为全驻）；重载带宽默认取 A8 D2H/H2D=100GB/s；不含投机/SLO 联动（按要求）；
8. 不含：prefill 耗时、投机解码、PD 配比搜索、DP 多实例吞吐聚合（DP 仅按实例内 batch 折算部分项）。

## 与主工程的关系

- 公式来源：`presets.py`（V4.1-Flash/V4-Ultra 预设与 A6 硬件字段结构）、`llm_memory_calculator.py`（V4 权重/KV）、`pd_latency_estimator.py`（decode 计算/访存/通信/向量）；
- 设计参照：`lpu_research/deep_dive_deployment_parallelism.md` 的 AFD 形态与"驻留集最小化"分析（A 池 KV 决定并发、F 池与上下文解耦、每层激活交换、向量/通信开销主导 SRAM 型硬件 TPOT 的结构判读）。
