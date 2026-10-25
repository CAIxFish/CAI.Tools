# 小薄荷分层重绘：美术约束与生成记录

日期：2026-10-25

用户确认：三个朝向的主体均为正圆。当前左右侧面的椭圆属于需要修正的问题。

## 最终交付方式

- 工具：内置 imagegen，透明 RGBA；未使用 API/CLI 付费回退。
- 生产原画：parts.png，1254×1254，九个分层部件。
- 原始生成文件：exec-9470f6ad-cf2a-4b8f-9929-7ebe0f77c265.png。
- 实际绘制：rig.ts 将球壳归一到直径 124 的圆，正面与双侧共用同一圆形裁切和外描边；动作仅改变部件轨迹，不拉伸球体。
- 兼容图集：atlas.png 由 scripts/build-pet-atlas.cjs 调用同一生产绘制函数生成。全帧基于同一部件，避免逐帧生成的体积漂移。
- 图集不是独立美术来源。调整 rig.ts 或 parts.png 后，须重新执行 node_modules/.bin/electron.cmd scripts/build-pet-atlas.cjs。
- 左右球面内部使用分别绘制的视图，保留左上光源；身体圆形尺寸、四肢运动参数及相位共用。
- 过渡：咖啡有举杯/停留/收杯；睡眠换装在同一圆形轮廓内完成，手脚同步收拢；暂停冻结动作与过渡。
- 互动：轻抚眯眼、唤醒睁眼、落定轻微重心回稳；无互动按钮。

## 最终分层原画提示词

```text
Create a production 2D animation PARTS ATLAS for the SAME mint spherical robot as reference. Exactly THREE columns and THREE rows (9 equal square cells) in a 1536x1536 transparent PNG, each cell 512x512. One isolated part per cell, centered, generous clear margins. No text, no grid, no backdrop, no outer glow, no shadow. Crisp deep green outlines, mint enamel with restrained cel shading and upper-left painted highlight, cream face and black eyes, same character identity as reference.
TOP ROW:
Cell1: ONLY front-facing main circular green shell, perfectly round width equals height, approximately 400x400 centered at (256,256). Cream oval face, two black oval eyes. NO ears, no antenna, no hands or feet. It is a single isolated perfect circular disc/spherical body.
Cell2: ONLY right-facing main circular green shell, precisely same 400x400 circle as cell1. Cream facial surface wraps around right edge, one black eye. One small dark teal near-side circular ear disc painted onto the side around (200,255). NO outside ears, no antenna, hands or feet.
Cell3: ONLY left-facing main circular shell, exact structural mirror of cell2 with cream panel at left and near-side ear disc at right, same perfect 400x400 circle. Lighting still from upper left. NO outside parts.
MIDDLE ROW:
Cell4: ONLY one mint-green rounded oval mitten hand, slightly taller than wide, no fingers, no arm, no body, closed outline. Centered ~220x280.
Cell5: ONLY one short dark green oval shoe/foot, ~320x170, side-front view matching the tiny shoes in reference, no leg/body.
Cell6: ONLY orange ball antenna with dark teal short stalk attached below. Orange ball has small painted white highlight, absolutely no luminous halo. ~160x230 total.
BOTTOM ROW:
Cell7: ONLY sleeping main circular sphere, same 400x400 circle. Face angled slightly left/down, teal eye mask, lavender blanket snugly wrapping right half of THIS same circle, tiny cream pillow inside lower left circle. NO external antenna, feet or hands, NO second body or protruding blanket. Everything fits within one circular silhouette.
Cell8: ONLY small takeaway coffee cup, brown lid, cream paper, brown sleeve, ~200x260, no hands/body.
Cell9: ONLY one small glossy dark teal circular ear disc seen from front as a vertical oval, ~150x250, no body.
Each part is fully opaque inside a clean closed outline with transparent outside. Keep cell boundaries absolutely clear. This is a technical parts atlas for a consistent rigid circular body animated with separate hands and feet, not a collage of full characters.
```

## 已拒绝候选

整张 48 帧图集的两次直接生成存在逐帧体型/手脚不一致，未接入生产。三视图中间稿还存在外部光晕，未作为运行时素材。最终采用上方九宫格分层原画。

## 验收边界

几何、接缝、状态与暂停由自动化验证；美术观感须同时检查原尺寸、放大、浅深背景与实际 Electron 截图。自动测试不代替用户对角色风格的最终审阅。
