# Task 25 长期训练记忆提炼评测

以一条训练场景为一个计分单位。[题集](./memory-eval-cases.jsonl)含 22 条合成用例，其中 15 条期望提炼训练规律，7 条期望空数组。六类记忆均有正例。MEM-018～021 检查已有条目、同义重复以及新条件，MEM-022 检查笔记中提及的计划日期。输入中的日期和人物信息均用于测试。

## 运行

使用仓库的 Node 26 和 API 依赖。以下命令从仓库根目录运行，输出目录应为新目录。运行器只将每行的 `payload` 发给模型。模型输出经过生产版 `runPipeline`，格式不合规时使用其单次修正机制。评测读取合成输入，结果写到输出目录。

```sh
node api/scripts/eval-coach-memory.mjs prepare docs/dev/memory-eval-cases.jsonl task25-prepared
python scripts/review-memory-eval.py export task25-prepared task25-prepared/review.csv
```

**团队服务器的 HTTP 模型。** 在能读取 Coach 实例配置的环境运行，将 `prepare` 改为 `server` 并使用新的输出目录。实例使用个人配置时，可通过 `EVAL_PROFILE_ID` 选择有模型权限的测试账号。模型 ID、服务商和端点主机写入清单；凭据留在运行环境。每轮会产生至少 22 次提炼调用，修正和传输重试会增加调用次数。

若在已部署的 Docker Compose 主机执行，可在含本题集和两个脚本的检出目录运行下面的命令。它使用正在运行的 API 容器内的 Prompt、适配器和配置；无须重启 App。

```sh
run="task25-$(date +%Y%m%d-%H%M%S)"
docker compose cp docs/dev/memory-eval-cases.jsonl "api:/tmp/$run-input.jsonl"
docker compose exec -T -w /app/coach api node --input-type=module - server "/tmp/$run-input.jsonl" "/tmp/$run" < api/scripts/eval-coach-memory.mjs
docker compose cp "api:/tmp/$run" "./$run"
python3 scripts/review-memory-eval.py export "$run" "$run/review.csv"
```

**独立兼容接口。** 在本机指定 `OPENAI_BASE_URL`、`EVAL_MODEL` 和接口要求的 `OPENAI_API_KEY` 后，可用 `compatible` 代替 `server`。在评审备注中写明是否与部署版本一致。调用失败时保留已完成的记录和错误类别；账号、配额或网络故障排除后另起一轮，保存成功与失败两份记录。

每轮的 `manifest.json` 记录用例集及 Prompt 哈希、模型配置和开始时间。`responses.jsonl` 每行保留用例编号、每次调用的原文、有效输出、格式校验结果和时间。`review.csv` 对齐飞书的 14 列，展示最后一次输出，可通过编号回查首轮和修正轮。

## 人工判定

1. 对照训练记录与期望结果，核对动作、条件、数值以及否定词。一条输出有多项记忆时，逐项核对。允许同义转述。
2. 检查类别与结论是否匹配，证据日期是否既在输入中出现、又实际支持该结论。期望为空的用例必须确实返回空列表。已有规律仅在有实质新证据或新条件时才应更新。
3. 任何虚构、漏提关键条件、额外无依据条目、泄露标识信息、诊断或处方、错误合并、修正后仍不合规，均整例记“错误”。在“错误类型”和“备注”写出具体偏差。服务商鉴权、配额或网络故障保留待测。
4. 实际评审人在“测试人”填写姓名，在“判定”填“正确”或“错误”。飞书中的“测试人”为人员字段，“关联需求”为关联记录，导入时应映射到实际成员和 M-6 需求记录。每次更新按用例编号核对，保留其他测试集的数据。

```sh
python scripts/review-memory-eval.py score RUN_DIR REVIEWED.csv
```

全部 22 条完成人工判定后，正确数至少 18 条达到 80% 门槛（18/22 ≈ 81.82%，17/22 ≈ 77.27%）。程序对未判完返回状态 2，对判完但低于门槛返回状态 1。保留首轮结果与错误案例。若后续调整 Prompt，应使用同一题集单独记录复测轮次。

## 2026-12-04 服务器复测

第二轮使用模型 `deepseek-v4.1-flash-1017`，提炼提示词哈希为 `9cc876c0bd131e13817f7b3fb8e0f797962c68eca42930e8f5b828c1a4044aae`。22 条均在首次调用通过格式校验。人工评定 21 条正确、1 条错误，正确率 95.45%，达到 80% 的验收门槛。

MEM-001 判错。两次训练都记录了肩部不适，只有第一次写明停止动作，输出却称两次都停下。MEM-009 经复核判对，接受对周五固定训练时长的概括。
