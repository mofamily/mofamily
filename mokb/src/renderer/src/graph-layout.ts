// 知识图谱确定性力导向布局引擎（2026-12-06 从 Explore.vue 抽出，可单测）。
// 设计参考 GitHub 成熟图可视化方案（不引运行时依赖）：
//   · d3/d3-force —— 成对斥力(charge) + 链接弹簧 + 中心引力 + alpha 衰减收敛、速度阻尼积分；
//   · mbostock《Cluster Force Layout》—— 文档节点向所属项目 hub 聚类吸附（hub 引力更强）；
//   · cytoscape fit —— 布局后按内容包围盒适配视口。
// 无随机数：同一份数据永远得到同一张图（截图可复现、单测可断言）。

/** 仿真收敛空间（布局完成后由 fitCanvas 按实际包围盒归一，这只是迭代时的活动范围）。 */
export const SIM_W = 940;
export const SIM_H = 640;

export interface SimNode { x: number; y: number; vx: number; vy: number; r: number; hub: boolean; fixed?: boolean }
export interface SimLink { s: number; t: number; dist: number }

/** 力参数（2026-12-07 视觉密度定稿，预览调参验证：聚类紧凑、小项目 hub 分散、标签可读）。
 * charge 越小整体越紧；docGravity 越大聚类越抱团；pad 越小节点可排得越密。 */
export interface RelaxOptions {
  charge?: number;
  docGravity?: number;
  hubGravity?: number;
  padDoc?: number;
  padHub?: number;
}

/** 力导向松弛：原地修改 nodes 的 x/y。大图（>150 节点）提前收敛，单次布局百毫秒级。 */
export function forceRelax(nodes: SimNode[], links: SimLink[], options: RelaxOptions = {}): void {
  const charge = options.charge ?? 1500;
  const docGravity = options.docGravity ?? 0.07;
  const hubGravity = options.hubGravity ?? 0.105;
  const padDoc = options.padDoc ?? 4;
  const padHub = options.padHub ?? 24;
  const cx = SIM_W / 2;
  const cy = SIM_H / 2;
  const big = nodes.length > 150;
  let alpha = 1;
  const decay = big ? 0.952 : 0.9772;
  const iters = big ? 170 : 300;
  for (let iter = 0; iter < iters && alpha > 0.001; iter++) {
    // 成对斥力（charge），远距截断保性能
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = (i % 3 - 1) || 0.9; dy = (j % 3 - 1) || -0.6; d2 = dx * dx + dy * dy; }
        else if (d2 > 60000) continue;
        const d = Math.sqrt(d2);
        const f = (charge * alpha) / d2;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        a.vx -= fx; a.vy -= fy;
        b.vx += fx; b.vy += fy;
      }
    }
    // 链接弹簧：把相连节点拉向目标距离
    for (const l of links) {
      const a = nodes[l.s];
      const b = nodes[l.t];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = ((d - l.dist) * 0.05 * alpha) / d;
      a.vx += dx * f; a.vy += dy * f;
      b.vx -= dx * f; b.vy -= dy * f;
    }
    // 中心引力（hub 更强 → 文档向项目聚类）+ 速度阻尼积分
    for (const n of nodes) {
      const g = (n.hub ? hubGravity : docGravity) * alpha;
      n.vx += (cx - n.x) * g;
      n.vy += (cy - n.y) * g;
      n.vx *= 0.8; n.vy *= 0.8;
      n.x += Math.max(-12, Math.min(12, n.vx));
      n.y += Math.max(-12, Math.min(12, n.vy));
    }
    // 碰撞分离（两轮）：任何节点不叠圆
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const min = a.r + b.r + (a.hub || b.hub ? padHub : padDoc);
          const d2 = dx * dx + dy * dy;
          if (d2 === 0 || d2 >= min * min) continue;
          const d = Math.sqrt(d2);
          const push = ((min - d) / d) * 0.3;
          a.x -= dx * push; a.y -= dy * push;
          b.x += dx * push; b.y += dy * push;
        }
      }
    }
    alpha *= decay;
  }
}

/** 布局后按内容包围盒归一：画布收紧到图形实际大小（留标签占位与边距），原点移到 (pad,pad)。
 * pad 48：除节点半径外再给 hub 横向标签（如「workbuddy · 172」半宽约 55px）留出呼吸空间。 */
export function fitCanvas(
  nodes: Array<{ x: number; y: number; r: number }>,
  labelPad = 34,
  pad = 48,
  minW = 720,
  minH = 560,
): { width: number; height: number } {
  if (!nodes.length) return { width: SIM_W, height: SIM_H };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.r);
    maxX = Math.max(maxX, n.x + n.r);
    minY = Math.min(minY, n.y - n.r);
    maxY = Math.max(maxY, n.y + n.r + labelPad);
  }
  let width = Math.ceil(maxX - minX + pad * 2);
  let height = Math.ceil(maxY - minY + pad * 2);
  if (width < minW || height < minH) {
    // 小图内容居中放进最小画布——meet 放大倍率有上限，节点/标签不再被吹大
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    width = Math.max(width, minW);
    height = Math.max(height, minH);
    const shiftX = width / 2 - cx;
    const shiftY = height / 2 - cy;
    for (const n of nodes) { n.x += shiftX; n.y += shiftY; }
    return { width, height };
  }
  const shiftX = pad - minX;
  const shiftY = pad - minY;
  for (const n of nodes) { n.x += shiftX; n.y += shiftY; }
  return { width, height };
}

/** 小图放大（2026-12-11 图谱下钻）：内容包围盒明显小于上限时，整张图绕包围盒中心等比放大到接近占满；
 * 节点半径只按开方放大——间距拉开了，点又不会变成大饼，也不会新产生叠圆（圆心距放大的倍数 ≥ 半径和放大的倍数）。
 * 只用于项目内视图：10 个文档的小项目原本缩在画布中央一小块，关联边挤在一起看不清。返回实际放大倍率（1=没动）。 */
export function spreadSmall(nodes: SimNode[], maxW: number, maxH: number, maxFactor = 2.2): number {
  if (nodes.length < 2) return 1;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.r);
    maxX = Math.max(maxX, n.x + n.r);
    minY = Math.min(minY, n.y - n.r);
    maxY = Math.max(maxY, n.y + n.r);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (w <= 0 || h <= 0) return 1;
  const factor = Math.min(maxW / w, maxH / h, maxFactor);
  if (factor <= 1.15) return 1;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const grow = Math.sqrt(factor);
  for (const n of nodes) {
    n.x = cx + (n.x - cx) * factor;
    n.y = cy + (n.y - cy) * factor;
    n.r *= grow;
  }
  return factor;
}

/** 节点之间最大的叠压量（画布单位）：0 = 两两不叠圆。 */
function overlapOf(nodes: ReadonlyArray<{ x: number; y: number; r: number; fixed?: boolean }>, pad: number): number {
  let worst = 0;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const overlap = a.r + b.r + pad - Math.hypot(b.x - a.x, b.y - a.y);
      if (overlap > worst) worst = overlap;
    }
  }
  return worst;
}

/** 一块矩形范围（画布单位）：原点 (x, y)，不填原点就是 (0, 0)。 */
export interface SimBox { x?: number; y?: number; w: number; h: number }

/** 碰撞分离（可单独调用）：把叠在一起的节点推开；钉住的节点（fixed）不动，由对方让开。
 *  给了 range 时再把没钉住的节点限制在这块范围之内（节点圆不出这个框）。
 *  strength：每轮推掉叠压量的多少（默认 1 = 一步推到刚好不叠；拖动时用小一些的值，免得和弹簧较劲）。
 *  repel：软斥力系数（大于 0 时，离得近但没叠上的节点也互相让开，整团才会往空的地方散开）。
 *  返回做完之后残余的最大叠压量（0 = 完全分开）。 */
export function separate(
  nodes: Array<{ x: number; y: number; r: number; fixed?: boolean }>,
  options: { passes?: number; pad?: number; strength?: number; repel?: number; range?: SimBox } = {},
): number {
  const passes = options.passes ?? 2;
  const pad = options.pad ?? 4;
  const strength = options.strength ?? 1;
  const repel = options.repel ?? 0;
  const { range } = options;
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        if (a.fixed && b.fixed) continue;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        const min = a.r + b.r + pad;
        // 软斥力的作用范围：离得近的节点即使没叠上也互相让一让，整团才会往空的地方散开
        const reach = repel ? (a.r + b.r) * 3 : 0;
        let d = Math.hypot(dx, dy);
        if (d >= min && d >= reach) continue;
        if (d < 1e-6) {
          // 两个圆心完全重合：按索引给一个确定的方向（不引随机数，结果可复现）
          const angle = ((i * 37 + j * 53) % 360) * (Math.PI / 180);
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          d = 1;
        }
        // 推开的总量：叠压量 × strength（默认 1：一步推到刚好不叠）+ 软斥力（离得越近推得越多）；一端钉住时由另一端承担全部
        let amount = d < min ? (min - d) * strength : 0;
        if (repel && d < reach) amount += (reach - d) * repel;
        const moveA = a.fixed ? 0 : b.fixed ? amount : amount / 2;
        const moveB = b.fixed ? 0 : a.fixed ? amount : amount / 2;
        a.x -= (dx / d) * moveA;
        a.y -= (dy / d) * moveA;
        b.x += (dx / d) * moveB;
        b.y += (dy / d) * moveB;
      }
    }
    if (range) {
      const x0 = range.x ?? 0;
      const y0 = range.y ?? 0;
      for (const n of nodes) {
        if (n.fixed) continue;
        // 圆比范围还宽/高时这一个方向不拦（否则下限超过上限，节点反而被弹到范围外）
        if (n.r * 2 < range.w) n.x = Math.min(x0 + range.w - n.r, Math.max(x0 + n.r, n.x));
        if (n.r * 2 < range.h) n.y = Math.min(y0 + range.h - n.r, Math.max(y0 + n.r, n.y));
      }
    }
  }
  return overlapOf(nodes, pad);
}

/** 铺满画布（2026-12-12 用户反馈「节点过多，放大之后展示的还是很小」）。
 *  力布局的结果近似一团；放进又宽又矮的画布时被高度卡住，左右大片空白用不上，节点只能缩得很小。
 *  节点多（> 40 个）的图：先把较窄的方向拉开到与画布同比例，再把节点逐渐变大——每变大一点就松弛一轮
 *  （软斥力 + 碰撞分离，并把节点挡在画布内框里）；变到刚好开始挤不下为止（最多 2.2 倍）。
 *  最后哪个方向还明显没占满，就把位置沿那个方向拉开到占满内框。
 *  最终节点两两不叠圆、整张图占满画布（1 画布单位 ≈ 1 屏幕像素）。
 *  图本来就放得下、只是比内框小的（四五十到八十个节点）：先等比放大到接近占满内框，再逐步变大。
 *  节点少的图不走这条路（仍按 spreadSmall 等比放大成居中的一团）。
 *  返回节点半径相对原来的倍率（小图分支返回的是 spreadSmall 的间距放大倍率；1 = 没动）。 */
export function packCanvas(
  nodes: SimNode[],
  boxW: number,
  boxH: number,
  options: { maxGrow?: number; pinHubs?: boolean } = {},
): number {
  // 内框 = 画布去掉 fitCanvas 的边距与标签占位：这样铺满内框之后，fitCanvas 给出的画布正好等于屏幕上的画布
  const pad = 48;
  const labelPad = 34;
  const innerW = boxW - pad * 2;
  const innerH = boxH - pad * 2 - labelPad;
  if (nodes.length < 2 || innerW < 80 || innerH < 80) return 1;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.r);
    maxX = Math.max(maxX, n.x + n.r);
    minY = Math.min(minY, n.y - n.r);
    maxY = Math.max(maxY, n.y + n.r);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (!(w > 0 && h > 0) || w > 1e6 || h > 1e6) return 1;
  // 节点少的图：整体等比放大成居中的一团就够了（见 spreadSmall）；节点多的图才铺满画布
  if (nodes.length <= 40) return spreadSmall(nodes, innerW, innerH);

  // 1) 整体缩到放得进内框：位置和半径一起缩，不会产生叠圆；本来就放得下的不缩小
  const fit = Math.min(1, innerW / w, innerH / h);
  // 2) 拉到与画布同比例：只拉开较短的那个方向（拉开不会产生叠圆）
  const boxAspect = innerW / innerH;
  const graphAspect = w / h;
  const sx = fit * (graphAspect < boxAspect ? Math.min(boxAspect / graphAspect, 2.6) : 1);
  const sy = fit * (graphAspect >= boxAspect ? Math.min(graphAspect / boxAspect, 2.6) : 1);
  // 图本来就放得下（没被缩小）、拉开之后仍明显比内框小：位置再等比放大到接近占满内框，半径按开方放大（与 spreadSmall 同款）。
  // 四五十到八十个节点的图过了「小图」的分界，不放大就会缩在画布中间一大团
  const lift = fit >= 1 ? Math.min(innerW / (w * sx), innerH / (h * sy), 2.2) : 1;
  const up = lift > 1.15 ? lift : 1;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const baseR = nodes.map(n => n.r);
  // 半径倍率（相对原来的半径）：缩小了多少就是多少；等比放大时按开方跟着放大。项目大圆最多放到 1.6 倍（再大会压过周围的小点）
  let grow = fit * Math.sqrt(up);
  const radiusAt = (size: number): void => {
    nodes.forEach((n, i) => { n.r = baseR[i] * (n.hub ? Math.min(size, 1.6) : size); });
  };
  for (const n of nodes) {
    n.x = (n.x - cx) * sx * up;
    n.y = (n.y - cy) * sy * up;
    if (options.pinHubs && n.hub) n.fixed = true;
  }
  radiusAt(grow);
  // 3) 居中放进内框
  minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.r);
    maxX = Math.max(maxX, n.x + n.r);
    minY = Math.min(minY, n.y - n.r);
    maxY = Math.max(maxY, n.y + n.r);
  }
  for (const n of nodes) {
    n.x += innerW / 2 - (minX + maxX) / 2;
    n.y += innerH / 2 - (minY + maxY) / 2;
  }
  // 4) 逐步变大，变到刚好开始挤不下为止（倍率是相对原来的半径；等比放大已经放大过的，至少保留那一档）。
  //    上限 2.2 倍：真实数据里 179 个文档的项目在标准窗口下大约 2.6 倍才会挤到贴着，留一段空隙连线才看得清
  const maxGrow = Math.max(options.maxGrow ?? 2.2, grow);
  const range = { w: innerW, h: innerH };
  // 软斥力让离得近的节点互相让开：只靠「叠上了才推开」的话，纵向的邻居只会上下互相挤，左右的大片空白用不上
  const settle = (): number => separate(nodes, { passes: 10, pad: 3, repel: 0.06, range });
  settle();
  let best = nodes.map(n => [n.x, n.y]);
  for (let step = 0; step < 40; step++) {
    const next = grow * 1.06;
    if (next > maxGrow) break;
    const before = best;
    radiusAt(next);
    if (settle() > 0.5) {
      // 挤不下了：退回上一步
      radiusAt(grow);
      nodes.forEach((n, i) => { n.x = before[i][0]; n.y = before[i][1]; });
      break;
    }
    grow = next;
    best = nodes.map(n => [n.x, n.y]);
  }
  radiusAt(grow);
  // 5) 还有哪个方向明显没占满（特别宽或特别矮的画布、放大到上限就停了的情况）：位置沿这个方向拉开到占满内框。
  //    只拉开圆心距、半径不变，不会产生叠圆；拉伸倍数封顶 3 倍，免得离谱的画布比例把图拉成一条线
  for (let pass = 0; pass < 2; pass++) {
    minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x - n.r);
      maxX = Math.max(maxX, n.x + n.r);
      minY = Math.min(minY, n.y - n.r);
      maxY = Math.max(maxY, n.y + n.r);
    }
    const fillX = maxX - minX < innerW * 0.96 ? Math.min(innerW / (maxX - minX), 3) : 1;
    const fillY = maxY - minY < innerH * 0.96 ? Math.min(innerH / (maxY - minY), 3) : 1;
    if (fillX === 1 && fillY === 1) break;
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    for (const n of nodes) {
      n.x = innerW / 2 + (n.x - midX) * fillX;
      n.y = innerH / 2 + (n.y - midY) * fillY;
    }
  }
  return grow;
}

export interface DragNode { x: number; y: number; r: number; ax: number; ay: number; vx: number; vy: number; fixed?: boolean }
export interface DragLink { s: number; t: number; dist: number }

/** 拖动节点时的一步松弛（2026-12-12 用户反馈：别的软件能拖动节点、关联节点跟着动）。
 *  被拖的节点钉在鼠标处（fixed）；和它相连的节点被连线弹簧带动，同时被「原位」（ax, ay，拖动开始时的位置）拉住——
 *  离被拖节点越远带动越少，整张图不会跟着跑；节点之间不叠圆。原地修改 x / y / vx / vy。
 *  没有拖动时整张图处于平衡（弹簧都是原长、每个节点都在原位），调用它不会让图发生变化。
 *  速度按「实际位移」算：被别的节点挡住时不会一边累积「想过去」的速度、一边被推开，停在某处时不会来回抖。
 *  range：可见范围——被带动的节点顶在范围边上就不再往外走（被拖的节点是钉住的，由调用方限制）。 */
export function dragRelax(nodes: DragNode[], links: DragLink[], alpha = 0.5, range?: SimBox): void {
  for (const link of links) {
    const a = nodes[link.s];
    const b = nodes[link.t];
    if (a.fixed && b.fixed) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.hypot(dx, dy) || 1;
    const pull = ((d - link.dist) * 0.2 * alpha) / d;
    const moveA = a.fixed ? 0 : b.fixed ? 1 : 0.5;
    const moveB = b.fixed ? 0 : a.fixed ? 1 : 0.5;
    // dx = b − a：拉长了（pull > 0）两端相向收拢，压短了（pull < 0）两端互相推开
    a.vx += dx * pull * moveA;
    a.vy += dy * pull * moveA;
    b.vx -= dx * pull * moveB;
    b.vy -= dy * pull * moveB;
  }
  const beforeX: number[] = [];
  const beforeY: number[] = [];
  nodes.forEach((n, i) => {
    beforeX[i] = n.x;
    beforeY[i] = n.y;
    if (n.fixed) {
      n.vx = 0;
      n.vy = 0;
      return;
    }
    n.vx = (n.vx + (n.ax - n.x) * 0.12 * alpha) * 0.6;
    n.vy = (n.vy + (n.ay - n.y) * 0.12 * alpha) * 0.6;
    n.x += Math.max(-14, Math.min(14, n.vx));
    n.y += Math.max(-14, Math.min(14, n.vy));
  });
  separate(nodes, { passes: 2, pad: 2, strength: 0.5, range });
  nodes.forEach((n, i) => {
    if (n.fixed) return;
    n.vx = n.x - beforeX[i];
    n.vy = n.y - beforeY[i];
  });
}

export interface LabelNode { id: string; x: number; y: number; r: number; weight?: number }
export interface LabelRequest {
  id: string;
  text: string;
  /** 字号（屏幕像素）：画布上的标签不随缩放变大小 */
  fontPx: number;
  /** 重要程度：越大越先挑位置 */
  weight: number;
  /** 首选方向（弧度，画布坐标：正数朝下）。不传=正下方 */
  toward?: number;
  /** 放不下也要放（本项目节点的名字） */
  always?: boolean;
}
export interface LabelSpot { dx: number; dy: number }
interface LabelBox { cx: number; cy: number; hw: number; hh: number }

/** 估标签文字宽度（屏幕像素），另留 4px 余量。
 *  按字符类别估：中文等全角字符一个字宽；i l j 和标点这类窄字符约 0.3 个字宽；t f r 约 0.37；m w 约 0.86；
 *  大写约 0.67、数字约 0.56、其余小写约 0.53、空格约 0.27。
 *  （以前半角一律按 0.6 算：「.pitfall_manual.md」被估成 124px、实际只有 80px——按虚胖的框排布，名字会离节点多出十几像素，
 *  还会白白挤掉一些名字。） */
export function labelTextPx(text: string, fontPx: number): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x2e7f) em += 1;
    else if ('ilj.|![](){}:;\'",'.includes(ch)) em += 0.3;
    else if ('tfr-_'.includes(ch)) em += 0.37;
    else if ('mwMW'.includes(ch)) em += 0.86;
    else if (ch === ' ') em += 0.27;
    else if (code >= 65 && code <= 90) em += 0.67;
    else if (code >= 48 && code <= 57) em += 0.56;
    else em += 0.53;
  }
  return em * fontPx + 4;
}

/** 标签相对节点圆心的偏移 → 标签外接框（画布单位）。排布与单测共用同一套几何。 */
export function labelBox(node: LabelNode, text: string, fontPx: number, spot: LabelSpot, unit: number): LabelBox {
  const font = fontPx * unit;
  const cy = node.y + spot.dy - font * 0.35;
  return { cx: node.x + spot.dx, cy, hw: (labelTextPx(text, fontPx) * unit) / 2, hh: font * 0.6 + 1 };
}

/** 标签外接框（画布单位） */
export interface LabelBounds { x1: number; y1: number; x2: number; y2: number }

/** 标签排布（2026-12-11 下钻后名字互相压住）：标签按 weight 从大到小逐个找位置——
 * 先试首选方向，再依次试左右各偏 45°/90°/135°，最后试反方向；每个方向再试「贴近节点」与「再往外隔一个字高」两档距离
 * （往外那档自带 3 分代价：离节点远一点就看不出名字说的是哪个点，贴近的位置只要不算太糟就用贴近的）。
 * · 压住别的标签：硬约束（叠在一起谁也读不了）；
 * · 盖住节点圆：尽量不盖，实在没有干净位置时挑「盖得最不值钱」的位置——节点的 weight 就是盖住它的代价
 *   （大圆/重要节点代价高；带关联的文档若只能盖住重要节点，宁可先不显示名字，放大后节点拉开会重新出现）；
 * · 出画布（keepIn，当前可见范围）：宁可盖住好几个小点、压到标题图例，也不出画布（出画布的名字会被裁掉、读不全），
 *   但总好过盖住重要节点；
 * · 压住画布上别的东西（keepOut，如左上角的标题与图例）：同上，尽量让开；
 * · always 的标签无论如何都放（本项目节点必须有名有姓）。
 * unit：屏幕 1 像素 = 多少画布单位。返回「节点 id → 标签相对节点圆心的偏移」，没放下的不在表里。 */
export function placeLabels(nodes: LabelNode[], requests: LabelRequest[], unit: number, keepIn?: LabelBounds, keepOut: LabelBounds[] = []): Map<string, LabelSpot> {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const taken: LabelBox[] = [];
  const result = new Map<string, LabelSpot>();
  const hits = (a: LabelBox, b: LabelBounds): boolean =>
    a.cx + a.hw > b.x1 && a.cx - a.hw < b.x2 && a.cy + a.hh > b.y1 && a.cy - a.hh < b.y2;
  const cost = (box: LabelBox, own: string): number => {
    let sum = 0;
    for (const n of nodes) {
      if (n.id === own) continue;
      const gx = Math.max(box.cx - box.hw, Math.min(n.x, box.cx + box.hw)) - n.x;
      const gy = Math.max(box.cy - box.hh, Math.min(n.y, box.cy + box.hh)) - n.y;
      if (gx * gx + gy * gy < (n.r + 2) * (n.r + 2)) sum += n.weight ?? 1;
    }
    // 出画布的名字会被裁掉、读不全：比盖住好几个小点、压到标题图例都糟，但仍好过盖住重要节点（100 / 1000）
    if (keepIn && (box.cx - box.hw < keepIn.x1 || box.cx + box.hw > keepIn.x2 || box.cy - box.hh < keepIn.y1 || box.cy + box.hh > keepIn.y2)) sum += 9;
    // 字压字最刺眼：压到标题/图例的代价比盖住几个小点更高
    for (const area of keepOut) if (hits(box, area)) sum += 8;
    return sum;
  };
  for (const req of [...requests].sort((a, b) => b.weight - a.weight)) {
    const node = byId.get(req.id);
    if (!node || !req.text) continue;
    let best: { box: LabelBox; cost: number } | null = null;
    search: for (const turn of [0, 1, -1, 2, -2, 3, -3, 4]) {
      // 两档距离：贴着节点；再往外隔一个字高多。往外是加固定的一段、不是按比例放大——按比例的话名字越长甩得越远，
      // 长名字会被放到 100 像素外（界面上给这类名字画了引线）
      for (const extra of [0, 18]) {
        const angle = (req.toward ?? Math.PI / 2) + (turn * Math.PI) / 4;
        const ux = Math.cos(angle);
        const uy = Math.sin(angle);
        const hw = (labelTextPx(req.text, req.fontPx) * unit) / 2;
        const hh = req.fontPx * unit * 0.6 + 1;
        const dist = node.r + 5 + extra + Math.abs(ux) * hw + Math.abs(uy) * hh;
        const box: LabelBox = { cx: node.x + ux * dist, cy: node.y + uy * dist, hw, hh };
        if (taken.some(t => Math.abs(t.cx - box.cx) < t.hw + hw + 2 && Math.abs(t.cy - box.cy) < t.hh + hh + 2)) continue;
        // 往外那档离节点远，看不出名字说的是哪个点：本身就算 3 分——贴近的位置只压到一两个小点时，宁可压着小点
        const c = cost(box, node.id) + (extra ? 3 : 0);
        if (!best || c < best.cost) best = { box, cost: c };
        if (c === 0) break search;
      }
    }
    if (!best || (best.cost >= 100 && !req.always)) continue;
    taken.push(best.box);
    result.set(req.id, { dx: best.box.cx - node.x, dy: best.box.cy - node.y + req.fontPx * unit * 0.35 });
  }
  return result;
}
