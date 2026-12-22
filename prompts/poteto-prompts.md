# 土豆姐（Lauren Tan / poteto）的提示词

> 来源：ZAKER「Grok土豆姐神级提示词」、网易「Grok土豆姐的Agent实战经验，这套Harness已开源」、人人都是产品经理「全网刷屏的土豆姐提示词」。
> 保留其公开提示词的**原文**，并附每条的用法。

## 1. 动手前先对齐目标（原文）

restate in your own words what you think my goals are and what the problem i'm trying to solve is

**用法**：先让 AI 用自己的话复述目标与要解决的问题，理解偏了第一轮就纠偏，别等返工。

## 2. 反过来采访决策习惯（流程对齐/反向采访提示词）

- 让 AI **每次只问一个问题**，围绕：平时怎么决策、从哪里获取信息、怎么验收结果、什么情况必须停下来找你求助，一轮一轮把你脑子里潜藏的经验全问出来。
- 本质是 /grill-me（拷问我）：不急着动手，顺着决策树一步步追问，每个问题附上推荐答案。

## 3. 说人话，把黑话压成一句话（原文）

Restate your last message. Stop using jargon and speak coherently. State it more simply and concisely, like one human talking to another.

**用法**：多项目并行时，让 AI 用大白话把进展压缩到一眼能拍板：`/bro catch me up on everything since my last message, and if there are any action items for me give me enough context (exec summary) to make a call`。

## 4. 学专业词汇，才能许对愿（原文）

learn new words. you can only ask for what you can imagine

**用法**：缺词汇时先查专业术语再重写需求（如 hitstop、optimistic UI），别用模糊词让 AI 猜。

## 5. 大胆目标，拒绝凑合

- **许愿式（goal > process）**：别给 AI 写流程说明书，直接告诉它要什么结果、目标定得离谱一点。"帮我优化"AI 只微调几行；"快100倍"AI 才回头重想算法、缓存和数据结构。
- **修 Bug 不许尽量少改/先糊过去**：留下的每一行凑合写法，后续 Agent 都会当成团队标准复制。要就地从根本上彻底重理。

## 6. 实证验收，不接受口头保证

- 不接受 AI 只说"修好了"——要录屏截图、性能基线对比、并行多原型、前后数据对比，能复核的证据。
- 联网资料附出处；跑不出证据就明说没验。

## 7. 把规则写进结构，不写进文档

- **代码库绝大多数写给 AI 看的纯文字（AGENTS.md、Cursor Rules、Skills、规范）是负资产**：很多从未被模型打开，还白烧 Token、对修 Bug 得分无正面贡献。
- **Agent 会偷懒的后门**：注释能被用来"解释为什么这么写"而回避硬核重构；带借口注释的脏代码会被后续 Agent 像病毒一样复制。
- **倒金字塔（按投入产出比从高到低）**：改代码架构 → 类型/Lint/单元测试（硬拦截）→ 实证验证 → AGENTS.md 纯文字规则（跳过不报错）→ 人工逐行看代码。
- **同一类错犯两次才立规矩；新检查必须先在真实历史错误上红过一次**，没红过的检查什么都证明不了。

## 8. 先深后并行（pstack 的心法）

if you want to go fast, go deep first —— 先让单个 Agent 写得少、写得精、可自证，再谈多路并发。拒绝「20 个垃圾制造机同时飙代码」的假吞吐。
