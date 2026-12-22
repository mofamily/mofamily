// 图谱力导向布局引擎单测（2026-12-06 图谱重绘的硬证据）：
// 确定性（同数据同图）、防重叠（碰撞分离有效）、fit-to-view（视口收紧到内容）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  forceRelax, fitCanvas, spreadSmall, packCanvas, dragRelax, placeLabels, labelBox, labelTextPx, SIM_W, SIM_H,
  type SimNode, type DragNode, type DragLink,
} from '../src/renderer/src/graph-layout.ts';

/** 构造合成图：3 个项目 hub + 各挂 docsPerHub 个文档 + 少量跨项目引用边。 */
function synthetic(hubs = 3, docsPerHub = 10): { nodes: SimNode[]; links: Array<{ s: number; t: number; dist: number }> } {
  const nodes: SimNode[] = [];
  const links: Array<{ s: number; t: number; dist: number }> = [];
  for (let h = 0; h < hubs; h++) {
    const hubIdx = nodes.length;
    nodes.push({ x: SIM_W / 2 + Math.cos(h) * 120, y: SIM_H / 2 + Math.sin(h) * 120, vx: 0, vy: 0, r: 12, hub: true });
    for (let d = 0; d < docsPerHub; d++) {
      const docIdx = nodes.length;
      nodes.push({ x: SIM_W / 2 + Math.cos(d) * 60, y: SIM_H / 2 + Math.sin(d) * 60, vx: 0, vy: 0, r: 4, hub: false });
      links.push({ s: hubIdx, t: docIdx, dist: 40 });
    }
  }
  // 跨项目引用：每个 hub 的第 0 个文档引用下一个 hub 的第 0 个文档
  for (let h = 0; h < hubs; h++) {
    const from = 1 + h * docsPerHub;
    const to = 1 + ((h + 1) % hubs) * docsPerHub;
    links.push({ s: from, t: to, dist: 62 });
  }
  return { nodes, links };
}

function snapshot(nodes: SimNode[]): string {
  return JSON.stringify(nodes.map(n => [Math.round(n.x * 100) / 100, Math.round(n.y * 100) / 100]));
}

test('力布局确定性：同一份数据跑两遍，节点位置完全一致（截图与断言可复现）', () => {
  const a = synthetic();
  const b = synthetic();
  forceRelax(a.nodes, a.links);
  forceRelax(b.nodes, b.links);
  assert.equal(snapshot(a.nodes), snapshot(b.nodes));
});

test('力布局防重叠：任意两节点圆心距 >= 半径和（留容差），hub 间距更大', () => {
  const { nodes, links } = synthetic(3, 14);
  forceRelax(nodes, links);
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const dx = nodes[j].x - nodes[i].x;
      const dy = nodes[j].y - nodes[i].y;
      const d = Math.hypot(dx, dy);
      const min = nodes[i].r + nodes[j].r;
      assert.ok(d >= min - 3, `节点 ${i}#${nodes[i].hub ? 'hub' : 'doc'} 与 ${j}#${nodes[j].hub ? 'hub' : 'doc'} 距离 ${d.toFixed(1)} < ${min}`);
    }
  }
});

test('力布局聚类：文档节点离自己所属 hub 的连线距离接近目标（聚类骨架成立）', () => {
  const { nodes, links } = synthetic();
  forceRelax(nodes, links);
  const belongs = links.filter(l => nodes[l.s].hub);
  const dists = belongs.map(l => Math.hypot(nodes[l.t].x - nodes[l.s].x, nodes[l.t].y - nodes[l.s].y));
  const avg = dists.reduce((s, d) => s + d, 0) / dists.length;
  assert.ok(avg < 120, `文档-hub 平均距离 ${avg.toFixed(1)}px，聚类没有散掉`);
});

test('fitCanvas：画布包围全部节点、原点移入边距内，比仿真空间收紧', () => {
  const { nodes, links } = synthetic();
  forceRelax(nodes, links);
  const canvas = fitCanvas(nodes);
  const minX = Math.min(...nodes.map(n => n.x - n.r));
  const minY = Math.min(...nodes.map(n => n.y - n.r));
  const maxX = Math.max(...nodes.map(n => n.x + n.r));
  // 默认边距 36（2026-12-07 密度调优收紧）：断言按 pad-6 容差，不再写死旧值 40
  assert.ok(minX >= 30 && minY >= 30, `节点未移入边距：minX ${minX.toFixed(1)}, minY ${minY.toFixed(1)}`);
  assert.ok(maxX <= canvas.width - 30, `右边界溢出：maxX ${maxX.toFixed(1)} > ${canvas.width} - 30`);
  assert.ok(canvas.width < SIM_W * 1.2, `画布宽 ${canvas.width} 未收紧`);
});

test('fitCanvas：空图回落仿真空间', () => {
  const canvas = fitCanvas([]);
  assert.equal(canvas.width, SIM_W);
  assert.equal(canvas.height, SIM_H);
});

// ── 项目内视图（2026-12-11 用户反馈「下钻后关联关系没有了」的收尾）：小图放大 + 名字防叠 ──

test('spreadSmall：小图放大到上限倍数——间距等比拉开、半径只按开方放大，不新产生叠圆', () => {
  // 12 个点挤在约 130×100 的包围盒里（模拟 10 个文档的小项目下钻后缩在画布中央）
  const nodes: SimNode[] = [];
  for (let i = 0; i < 12; i++) {
    const angle = (i / 12) * Math.PI * 2;
    nodes.push({ x: 470 + Math.cos(angle) * 56, y: 320 + Math.sin(angle) * 41, vx: 0, vy: 0, r: 5 + (i % 3), hub: i === 0 });
  }
  const before = nodes.map(n => ({ x: n.x, y: n.y, r: n.r }));
  const factor = spreadSmall(nodes, 460, 400);
  assert.equal(factor, 2.2);
  nodes.forEach((n, i) => {
    assert.ok(Math.abs(n.x - (470 + (before[i].x - 470) * factor)) < 1e-9, 'x 应绕包围盒中心等比放大');
    assert.ok(Math.abs(n.y - (320 + (before[i].y - 320) * factor)) < 1e-9, 'y 应绕包围盒中心等比放大');
    assert.ok(Math.abs(n.r - before[i].r * Math.sqrt(factor)) < 1e-9, '半径应按开方放大');
  });
  // 圆心距放大的倍数（factor）大于半径和放大的倍数（√factor）：原本不叠的，放大后更不会叠
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const gap = Math.hypot(nodes[j].x - nodes[i].x, nodes[j].y - nodes[i].y) - nodes[i].r - nodes[j].r;
      assert.ok(gap > 0, `放大后节点 ${i} 与 ${j} 叠圆（间隙 ${gap.toFixed(1)}）`);
    }
  }
});

test('spreadSmall：内容本来就够大、或只有一个节点时不动图', () => {
  const wide: SimNode[] = [
    { x: 100, y: 100, vx: 0, vy: 0, r: 10, hub: true },
    { x: 700, y: 540, vx: 0, vy: 0, r: 5, hub: false },
  ];
  const single: SimNode[] = [{ x: 300, y: 200, vx: 0, vy: 0, r: 10, hub: true }];
  assert.equal(spreadSmall(wide, 460, 400), 1);
  assert.deepEqual(wide.map(n => [n.x, n.y, n.r]), [[100, 100, 10], [700, 540, 5]]);
  assert.equal(spreadSmall(single, 460, 400), 1);
  assert.deepEqual(single.map(n => [n.x, n.y, n.r]), [[300, 200, 10]]);
});

const overlapBoxes = (a: { cx: number; cy: number; hw: number; hh: number }, b: { cx: number; cy: number; hw: number; hh: number }): boolean =>
  Math.abs(a.cx - b.cx) < a.hw + b.hw && Math.abs(a.cy - b.cy) < a.hh + b.hh;

test('placeLabels：一排节点的名字两两不叠、确定性，且尽量不盖别的节点', () => {
  // 间距 70 小于名字宽度（约 80 像素）：全排正下方必然互相压住
  const nodes = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, x: 100 + i * 70, y: 300, r: 6 }));
  const requests = nodes.map((n, i) => ({ id: n.id, text: `文档-${i}-说明.md`, fontPx: 10, weight: 10 - i }));
  const first = placeLabels(nodes, requests, 1);
  assert.deepEqual([...first.entries()], [...placeLabels(nodes, requests, 1).entries()]);
  assert.equal(first.size, 8, '8 个名字都应找到位置');
  const boxes = nodes.filter(n => first.has(n.id)).map(n => labelBox(n, requests[Number(n.id.slice(1))].text, 10, first.get(n.id)!, 1));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlapBoxes(boxes[i], boxes[j]), `名字 ${i} 与 ${j} 叠在一起`);
  }
  // 这排节点周围很空：任何一个名字都不该盖到别的节点圆
  for (const n of nodes) {
    const box = labelBox(n, requests[Number(n.id.slice(1))].text, 10, first.get(n.id)!, 1);
    for (const other of nodes) {
      if (other.id === n.id) continue;
      const gx = Math.max(box.cx - box.hw, Math.min(other.x, box.cx + box.hw)) - other.x;
      const gy = Math.max(box.cy - box.hh, Math.min(other.y, box.cy + box.hh)) - other.y;
      assert.ok(Math.hypot(gx, gy) >= other.r, `${n.id} 的名字盖住了 ${other.id}`);
    }
  }
});

test('placeLabels：首选方向有别的节点时换方向；四周全是重要节点时先不显示，always 的照常显示', () => {
  // 目标节点正下方紧挨着一个节点：名字首选「正下方」，应当让开
  const target = { id: 't', x: 300, y: 300, r: 5 };
  const below = { id: 'b', x: 300, y: 322, r: 6 };
  const spot = placeLabels([target, below], [{ id: 't', text: '说明文档.md', fontPx: 10, weight: 50 }], 1).get('t');
  assert.ok(spot, '有干净位置时应显示名字');
  const box = labelBox(target, '说明文档.md', 10, spot, 1);
  const gx = Math.max(box.cx - box.hw, Math.min(below.x, box.cx + box.hw)) - below.x;
  const gy = Math.max(box.cy - box.hh, Math.min(below.y, box.cy + box.hh)) - below.y;
  assert.ok(Math.hypot(gx, gy) >= below.r, '名字不应盖住正下方的节点');

  // 四周密密麻麻都是重要节点（weight ≥ 100）：没有干净位置 → 不显示；本项目节点（always）无论如何都显示
  const crowded = [];
  for (let x = 150; x <= 450; x += 30) {
    for (let y = 150; y <= 450; y += 30) {
      if (Math.abs(x - 300) < 1 && Math.abs(y - 300) < 1) continue;
      crowded.push({ id: `c${x}-${y}`, x, y, r: 6, weight: 100 });
    }
  }
  const hub = { id: 't', x: 300, y: 300, r: 20, weight: 1000 };
  const nodes = [...crowded, hub];
  const text = '项目内的一篇文档.md';
  assert.equal(placeLabels(nodes, [{ id: 't', text, fontPx: 10, weight: 50 }], 1).has('t'), false, '只能盖住重要节点时应先不显示');
  const always = placeLabels(nodes, [{ id: 't', text, fontPx: 10, weight: 1000, always: true }], 1);
  assert.ok(always.has('t'), '本项目节点的名字必须显示');
  const hubBox = labelBox(hub, text, 10, always.get('t')!, 1);
  assert.ok(Number.isFinite(hubBox.cx) && hubBox.hw > 0);
});

test('labelTextPx：全角一个字宽；半角按字符类别估——窄字符比宽字符省地方，与界面上实际量到的宽度接近', () => {
  assert.equal(labelTextPx('墨库', 10), 2 * 10 + 4);
  // 界面上实际量到的几个名字（10px 字号）：.pitfall_manual.md 80px、design.md 46px、mobridge/踩坑复盘与防再犯手册.md 164px
  const near = (text: string, real: number) => {
    const got = labelTextPx(text, 10) - 4;
    assert.ok(Math.abs(got - real) <= real * 0.1 + 3, `「${text}」估成 ${got.toFixed(0)}px，实际 ${real}px`);
  };
  near('.pitfall_manual.md', 80);
  near('design.md', 46);
  near('mobridge/踩坑复盘与防再犯手册.md', 164);
  assert.ok(labelTextPx('iiiiii', 10) < labelTextPx('mmmmmm', 10) * 0.5, '窄字符应明显比宽字符省地方');
});

test('placeLabels：贴边的节点名字不跑出可见范围', () => {
  // 节点贴着画布左边，首选方向是「正左方」——名字若照这个方向放会整条出画布，应换到画布内的位置
  const node = { id: 'edge', x: 30, y: 300, r: 6 };
  const bounds = { x1: 0, y1: 0, x2: 720, y2: 560 };
  const text = '贴边的文档说明.md';
  const spot = placeLabels([node], [{ id: 'edge', text, fontPx: 10, weight: 50, toward: Math.PI }], 1, bounds).get('edge');
  assert.ok(spot);
  const box = labelBox(node, text, 10, spot, 1);
  assert.ok(box.cx - box.hw >= bounds.x1 && box.cx + box.hw <= bounds.x2, `名字横向出界：${box.cx - box.hw} ~ ${box.cx + box.hw}`);
  assert.ok(box.cy - box.hh >= bounds.y1 && box.cy + box.hh <= bounds.y2, '名字纵向出界');
  // 左上角有标题与图例压着画布：名字应排在它下方，而不是叠在文字上
  const corner = { id: 'corner', x: 200, y: 30, r: 8, weight: 1000 };
  const legend = { x1: 14, y1: 10, x2: 560, y2: 56 };
  const title = '角落项目 · 12';
  const cornerSpot = placeLabels([corner], [{ id: 'corner', text: title, fontPx: 13, weight: 1000, always: true }], 1, bounds, [legend]).get('corner');
  assert.ok(cornerSpot);
  const cornerBox = labelBox(corner, title, 13, cornerSpot, 1);
  assert.ok(cornerBox.cy - cornerBox.hh >= legend.y2, `名字压到了图例：上沿 ${cornerBox.cy - cornerBox.hh} < 图例下沿 ${legend.y2}`);
});

test('placeLabels：名字优先贴着自己的节点——贴近的位置只压到一个两个小点时，不为了找空地放到远处', () => {
  // 节点下方紧挨着一个小点（首选方向「正下方」贴近的位置会压到它）；再往外一档是空地
  const node = { id: 'doc', x: 300, y: 300, r: 6, weight: 100 };
  const dot = { id: 'dot', x: 300, y: 318, r: 3, weight: 1 };
  const text = 'document.md';
  const spot = placeLabels([node, dot], [{ id: 'doc', text, fontPx: 10, weight: 90 }], 1).get('doc');
  assert.ok(spot, '名字应显示');
  const box = labelBox(node, text, 10, spot, 1);
  // 名字外接框到节点圆边的距离（框上离圆心最近的点）
  const reach = Math.hypot(Math.max(Math.abs(box.cx - node.x) - box.hw, 0), Math.max(Math.abs(box.cy - node.y) - box.hh, 0)) - node.r;
  assert.ok(reach < 12, `名字离节点太远（${reach.toFixed(1)}）`);
  // 贴近的位置要盖住一排小点（代价高过「放远一点」）时，才放到外面那档
  const row = [-20, -7, 6, 19].map((dx, i) => ({ id: `d${i}`, x: 300 + dx, y: 318, r: 3, weight: 1 }));
  const crowded = placeLabels([node, ...row], [{ id: 'doc', text, fontPx: 10, weight: 90, toward: Math.PI / 2 }], 1).get('doc');
  assert.ok(crowded, '名字应显示');
});

// ── 节点拖动 + 大图铺满画布（2026-12-12 用户反馈：别的软件能拖动节点；节点过多时下钻还是很小）──

/** 内容包围盒（含半径）。 */
function boundsOf(nodes: Array<{ x: number; y: number; r: number }>): { w: number; h: number } {
  const xs = nodes.map(n => n.x);
  const ys = nodes.map(n => n.y);
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

test('packCanvas：小图走等比放大，与 spreadSmall 结果一致', () => {
  const cluster = (): SimNode[] => {
    const nodes: SimNode[] = [];
    for (let i = 0; i < 12; i++) {
      const angle = (i / 12) * Math.PI * 2;
      nodes.push({ x: 470 + Math.cos(angle) * 56, y: 320 + Math.sin(angle) * 41, vx: 0, vy: 0, r: 5 + (i % 3), hub: i === 0 });
    }
    return nodes;
  };
  const packed = cluster();
  const spread = cluster();
  // 画布 896×600：去掉边距与标签占位后内框 800×470
  assert.equal(packCanvas(packed, 896, 600), spreadSmall(spread, 800, 470));
  assert.deepEqual(packed.map(n => [Math.round(n.x * 100), Math.round(n.y * 100), Math.round(n.r * 100)]), spread.map(n => [Math.round(n.x * 100), Math.round(n.y * 100), Math.round(n.r * 100)]));
});

test('packCanvas：大图铺满画布——节点变大、两两不叠圆、都落在画布内框里、整张图接近画布的长宽比', () => {
  const { nodes, links } = synthetic(1, 179);
  // 半径调到接近真实大项目（文档 9、项目 20）：合成夹具默认的小圆会排得很紧凑，走不到「大图」分支
  nodes.forEach(n => { n.r = n.hub ? 20 : 9; });
  forceRelax(nodes, links);
  const before = boundsOf(nodes);
  const baseR = nodes.map(n => n.r);
  // 画布 1000×600：去掉边距与标签占位后内框 904×470——又宽又矮，原来这团图（约 320×320）被高度卡住
  const boxW = 1000;
  const boxH = 600;
  const innerW = boxW - 96;
  const innerH = boxH - 96 - 34;
  const grow = packCanvas(nodes, boxW, boxH, { pinHubs: true });
  assert.ok(grow > 1.2, `节点应明显变大（倍率 ${grow}）`);
  assert.ok(grow <= 2.2, `倍率不超过上限（${grow}）`);
  nodes.forEach((n, i) => {
    assert.ok(Math.abs(n.r - baseR[i] * (n.hub ? Math.min(grow, 1.6) : grow)) < 1e-9, `节点 ${i} 半径不对`);
    assert.ok(n.x - n.r >= -0.5 && n.x + n.r <= innerW + 0.5, `节点 ${i} 横向出框：${n.x - n.r} ~ ${n.x + n.r}`);
    assert.ok(n.y - n.r >= -0.5 && n.y + n.r <= innerH + 0.5, `节点 ${i} 纵向出框：${n.y - n.r} ~ ${n.y + n.r}`);
    for (let j = i + 1; j < nodes.length; j++) {
      const gap = Math.hypot(nodes[j].x - n.x, nodes[j].y - n.y) - n.r - nodes[j].r;
      assert.ok(gap >= 2.5, `节点 ${i} 与 ${j} 叠圆（间隙 ${gap.toFixed(2)}）`);
    }
  });
  const after = boundsOf(nodes);
  const boxAspect = innerW / innerH;
  const graphAspect = after.w / after.h;
  assert.ok(graphAspect / boxAspect > 0.8 && graphAspect / boxAspect < 1.25, `铺满后长宽比 ${graphAspect.toFixed(2)} 应接近画布 ${boxAspect.toFixed(2)}`);
  assert.ok(after.w > before.w, '横向应拉开（原来近似一团）');
});

test('packCanvas：四五十个节点的图也占满内框（不缩在画布中间一团），节点变大、两两不叠圆、不出框', () => {
  const { nodes, links } = synthetic(1, 60);
  nodes.forEach(n => { n.r = n.hub ? 18 : 7; });
  forceRelax(nodes, links);
  const before = boundsOf(nodes);
  // 画布 1000×500：去掉边距与标签占位后内框 904×370
  const boxW = 1000;
  const boxH = 500;
  const innerW = boxW - 96;
  const innerH = boxH - 96 - 34;
  const grow = packCanvas(nodes, boxW, boxH, { pinHubs: true });
  assert.ok(grow > 1, `节点应变大（倍率 ${grow}）`);
  assert.ok(grow <= 2.2, `倍率不超过上限（${grow}）`);
  const after = boundsOf(nodes);
  assert.ok(after.w > innerW * 0.85 || after.h > innerH * 0.85, `应占满内框至少一边：${after.w.toFixed(0)}×${after.h.toFixed(0)}（内框 ${innerW}×${innerH}）`);
  assert.ok(after.w > before.w * 1.5, `整张图应明显放大：${before.w.toFixed(0)} → ${after.w.toFixed(0)}`);
  nodes.forEach((n, i) => {
    assert.ok(n.x - n.r >= -0.5 && n.x + n.r <= innerW + 0.5, `节点 ${i} 横向出框：${n.x - n.r} ~ ${n.x + n.r}`);
    assert.ok(n.y - n.r >= -0.5 && n.y + n.r <= innerH + 0.5, `节点 ${i} 纵向出框：${n.y - n.r} ~ ${n.y + n.r}`);
    for (let j = i + 1; j < nodes.length; j++) {
      const gap = Math.hypot(nodes[j].x - n.x, nodes[j].y - n.y) - n.r - nodes[j].r;
      assert.ok(gap >= 2.5, `节点 ${i} 与 ${j} 叠圆（间隙 ${gap.toFixed(2)}）`);
    }
  });
});

test('packCanvas：特别宽而矮的画布，横向也拉开到占满内框（不再缩成中间竖着的一团）', () => {
  const { nodes, links } = synthetic(1, 120);
  nodes.forEach(n => { n.r = n.hub ? 18 : 7; });
  forceRelax(nodes, links);
  const boxW = 1600;
  const boxH = 500;
  const innerW = boxW - 96;
  const innerH = boxH - 96 - 34;
  packCanvas(nodes, boxW, boxH, { pinHubs: true });
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const n of nodes) { x1 = Math.min(x1, n.x - n.r); x2 = Math.max(x2, n.x + n.r); y1 = Math.min(y1, n.y - n.r); y2 = Math.max(y2, n.y + n.r); }
  assert.ok(x2 - x1 > innerW * 0.95, `横向应占满内框：${(x2 - x1).toFixed(0)} / ${innerW}`);
  assert.ok(y2 - y1 > innerH * 0.95, `纵向应占满内框：${(y2 - y1).toFixed(0)} / ${innerH}`);
  nodes.forEach((n, i) => {
    for (let j = i + 1; j < nodes.length; j++) {
      const gap = Math.hypot(nodes[j].x - n.x, nodes[j].y - n.y) - n.r - nodes[j].r;
      assert.ok(gap >= 2.5, `节点 ${i} 与 ${j} 叠圆（间隙 ${gap.toFixed(2)}）`);
    }
  });
});

test('dragRelax：给了可见范围时，被带动的节点顶在范围边上就不再往外走（不会拖出视野）', () => {
  // 一条链 A—B—C—D（弹簧原长 80，都朝右排）；可见范围 x 0~240、y 100~300
  const at = (i: number) => ({ x: 100 + i * 80, y: 200 });
  const sim: DragNode[] = [0, 1, 2, 3].map(i => ({ x: at(i).x, y: at(i).y, r: 6, ax: at(i).x, ay: at(i).y, vx: 0, vy: 0 }));
  const dragLinks: DragLink[] = [{ s: 0, t: 1, dist: 80 }, { s: 1, t: 2, dist: 80 }, { s: 2, t: 3, dist: 80 }];
  const range = { x: 0, y: 100, w: 240, h: 200 };
  // A 被拖到右边缘上
  sim[0].fixed = true;
  sim[0].x = 234;
  for (let step = 0; step < 200; step++) dragRelax(sim, dragLinks, 0.6, range);
  const moved = sim.map(n => Math.hypot(n.x - n.ax, n.y - n.ay));
  assert.ok(moved[1] > 10, `相连的节点仍被带动（移动 ${moved[1].toFixed(1)}）`);
  sim.forEach((n, i) => {
    assert.ok(n.x - n.r >= range.x - 1e-6 && n.x + n.r <= range.x + range.w + 1e-6, `节点 ${i} 横向出了可见范围：${n.x - n.r} ~ ${n.x + n.r}`);
    assert.ok(n.y - n.r >= range.y - 1e-6 && n.y + n.r <= range.y + range.h + 1e-6, `节点 ${i} 纵向出了可见范围`);
  });
  // 范围比节点还窄时不拦（否则下限超过上限，节点反而被弹出去）
  const wide: DragNode[] = [{ x: 50, y: 50, r: 6, ax: 50, ay: 50, vx: 0, vy: 0 }];
  dragRelax(wide, [], 0.6, { w: 8, h: 8 });
  assert.ok(Math.abs(wide[0].x - 50) < 1e-6 && Math.abs(wide[0].y - 50) < 1e-6, '范围装不下这个节点时不应挪动它');
});

test('dragRelax：没有拖动时整张图不动；拖动一个节点时相连的节点被带动、越远带动越少、无关的节点不动、不叠圆、停得住', () => {
  // 一条链 A—B—C—D（弹簧原长 80）+ 一个不与任何节点相连的 E
  const at = (i: number) => ({ x: 100 + i * 80, y: 200 });
  const sim: DragNode[] = [0, 1, 2, 3, 4].map(i => ({ x: at(i).x, y: at(i).y, r: 6, ax: at(i).x, ay: at(i).y, vx: 0, vy: 0 }));
  const dragLinks: DragLink[] = [{ s: 0, t: 1, dist: 80 }, { s: 1, t: 2, dist: 80 }, { s: 2, t: 3, dist: 80 }];
  const snapshot = (list: DragNode[]) => JSON.stringify(list.map(n => [n.x.toFixed(4), n.y.toFixed(4)]));
  const rest = snapshot(sim);
  for (let step = 0; step < 30; step++) dragRelax(sim, dragLinks, 0.6);
  assert.equal(snapshot(sim), rest, '平衡状态下调用不应让图发生变化');

  // 拖 A：往右移 120
  sim[0].fixed = true;
  sim[0].x += 120;
  const target = { x: sim[0].x, y: sim[0].y };
  for (let step = 0; step < 150; step++) dragRelax(sim, dragLinks, 0.6);
  assert.ok(Math.hypot(sim[0].x - target.x, sim[0].y - target.y) < 1e-6, '被拖的节点钉在鼠标处');
  const moved = sim.map(n => Math.hypot(n.x - n.ax, n.y - n.ay));
  assert.ok(moved[1] > 20, `相连的节点应被带动（移动 ${moved[1].toFixed(1)}）`);
  assert.ok(moved[1] < 110, `相连的节点只跟着走一部分，不是整体平移（移动 ${moved[1].toFixed(1)}）`);
  assert.ok(moved[1] > moved[2] && moved[2] > moved[3] && moved[3] > 0.3, `带动逐级减弱：${moved.slice(1, 4).map(v => v.toFixed(1)).join(' / ')}`);
  assert.ok(moved[4] < 1e-6, `不相连的节点不该动（移动 ${moved[4].toFixed(3)}）`);
  // 停得住：松手后不再自己动（再来 40 步位置不变）
  const settled = snapshot(sim);
  for (let step = 0; step < 40; step++) dragRelax(sim, dragLinks, 0.6);
  assert.ok(snapshot(sim) === settled, '到位后不应来回抖');
  for (let i = 0; i < sim.length; i++) {
    for (let j = i + 1; j < sim.length; j++) {
      const gap = Math.hypot(sim[j].x - sim[i].x, sim[j].y - sim[i].y) - sim[i].r - sim[j].r;
      assert.ok(gap >= 1, `拖动后节点 ${i} 与 ${j} 叠圆（间隙 ${gap.toFixed(2)}）`);
    }
  }
});
