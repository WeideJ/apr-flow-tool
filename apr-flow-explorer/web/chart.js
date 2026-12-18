const STEP_WIDTH = 244;
const OPTION_WIDTH = 300;
const OPTION_COLUMNS = 33;
const DECISION_WIDTH = 306;
const DECISION_HEIGHT = 124;
const LANE = 368;
const GAP = 19;
const LEFT = 164;

function optionLineCount(line) {
  const text = line.replaceAll("\t", "    ").replace(/[^\x00-\x7f]/gu, "xx");
  let count = 1, used = 0;
  for (const word of text.match(/\S+\s*|\s+/g) ?? []) {
    if (used && used + word.trimEnd().length > OPTION_COLUMNS) {
      count++;
      used = 0;
    }
    used += word.length;
    const wrapped = Math.max(0, Math.ceil((used - (word.length - word.trimEnd().length)) / OPTION_COLUMNS) - 1);
    count += wrapped;
    used -= wrapped * OPTION_COLUMNS;
  }
  return count;
}

function compact(steps) {
  const result = [];
  for (const step of steps) {
    if (step.kind !== "detail") {
      result.push(step);
      continue;
    }
    const previous = result.at(-1);
    if (previous?.kind === "details" && previous.state === step.state) previous.items.push(step);
    else result.push({...step, kind: "details", items: [step]});
  }
  return result;
}

export function layoutChart(steps, expanded) {
  const nodes = [], edges = [];
  let bottom = 0, right = 0;

  function node(step, depth, top, width, height) {
    const result = {...step, x: LEFT + depth * LANE, y: top, width, height};
    nodes.push(result);
    bottom = Math.max(bottom, top + height);
    right = Math.max(right, result.x + width / 2);
    return result;
  }

  function edge(points, status, label = "", arrow = true) {
    const unique = points.filter(([x, y], index) => index === 0 || x !== points[index - 1][0] || y !== points[index - 1][1]);
    if (unique.length > 1) edges.push({points: unique, status, label, arrow});
  }

  function connect(from, to, arrow = true) {
    if (!from) return;
    const points = [[from.x, from.y]];
    if (from.side && from.x !== to.x) points.push([to.x, from.y]);
    else if (from.x !== to.x) points.push([from.x, to.y]);
    points.push([to.x, to.y]);
    edge(points, from.status ?? to.state, from.label, arrow);
  }

  function out(box, status = null, label = "") {
    return {x: box.x, y: box.y + box.height, status, label};
  }

  function yes(box, status, label) {
    return {x: box.x + box.width / 2, y: box.y + box.height / 2, status, label, side: true};
  }

  function join(paths, depth, y, routed = false) {
    if (!paths.length && !routed) return {next: y, from: null};
    const point = node({kind: "join", state: "neutral"}, depth, y, 6, 6);
    for (const path of paths) connect(path, point, false);
    return {next: y + GAP, from: out(point)};
  }

  function conditional(branches, depth, top, from, loop) {
    const paths = [];
    let hasTest = false;
    for (const [index, branch] of branches.entries()) {
      if (branch.test === null) {
        ({next: top, from} = sequence(branch.body, depth, top, from, loop));
        break;
      }
      hasTest = true;
      const decision = node({...branch, kind: "decision", title: branch.test}, depth, top, DECISION_WIDTH, DECISION_HEIGHT);
      connect(from, decision);
      const taken = yes(decision, branch.yes, "True");
      const body = sequence(branch.body, depth + 1, taken.y + 12, taken, loop);
      if (body.from) paths.push({port: body.from, track: taken.x + 19 + Math.min(index, 4) * 7});
      top = Math.max(decision.y + decision.height + GAP, body.next);
      from = out(decision, branch.no, "False");
    }
    if (!hasTest || (!paths.length && !from)) return {next: top, from};
    const result = join(from ? [from] : [], depth, top, paths.length > 0);
    // Route branch exits in the gutter before the next branch's action boxes.
    for (const {port, track} of paths) {
      const bend = port.y + (port.side ? 0 : 11);
      edge([[port.x, port.y], [port.x, bend], [track, bend], [track, top], [result.from.x, top]],
        port.status, port.label, false);
    }
    return result;
  }

  function repeat(step, depth, top, from) {
    const decision = node({...step, kind: "loop", title: step.test}, depth, top, DECISION_WIDTH, DECISION_HEIGHT);
    connect(from, decision);
    const taken = yes(decision, step.yes, "True");
    const paths = {breaks: [], continues: []};
    const body = sequence(step.body, depth + 1, taken.y + 12, taken, paths);
    const track = taken.x + 26;
    const turnY = top + decision.height * .2;
    const turnX = decision.x + decision.width * .2;
    for (const path of [body.from, ...paths.continues].filter(Boolean)) {
      const bend = path.y + 11;
      edge([[path.x, path.y], [path.x, bend], [track, bend], [track, turnY], [turnX, turnY]],
        path.status ?? (step.yes === "inactive" ? "inactive" : "runtime"));
    }
    const next = Math.max(decision.y + decision.height + GAP, body.next);
    return join([out(decision, step.no, "False"), ...paths.breaks], depth, next);
  }

  function sequence(input, depth, top, incoming, loop = null) {
    let from = incoming;
    for (const step of compact(input)) {
      if (step.branches || step.kind === "loop") {
        const {next, from: continuation} = step.branches ? conditional(step.branches, depth, top, from, loop)
          : repeat(step, depth, top, from);
        from = continuation;
        top = next;
        continue;
      }
      const id = step.offset;
      const expandedGroup = step.kind === "details" && expanded.has(id);
      let height = 52;
      if (step.kind === "details") height = 32 + (expandedGroup ? step.items.length * 28 : 0);
      if (step.appOptions) {
        height = 36;
        for (const row of step.appOptions.rows) {
          height += 4 + 18 * row.split("\n").reduce((total, line) => total + optionLineCount(line), 0);
        }
      }
      const title = step.kind === "source" ? step.path?.split("/").at(-1) || step.expression : step.command;
      const width = step.appOptions ? OPTION_WIDTH : STEP_WIDTH;
      const box = node({...step, id, title, expanded: expandedGroup}, depth, top, width, height);
      connect(from, box);
      top += height + (step.kind === "details" ? 11 : GAP);
      from = out(box, step.state);
      if (step.kind === "block") {
        const body = sequence(step.body, depth, top, from, loop);
        top = body.next;
        from = body.from ?? out(box, "runtime");
      }
      if (step.kind === "terminal") {
        if (step.command === "break") loop?.breaks.push(from);
        if (step.command === "continue") loop?.continues.push(from);
        from = null;
      }
    }
    return {next: top, from};
  }

  const start = node({kind: "boundary", title: "Start", state: steps[0]?.state ?? "active"}, 0, 4, 138, 37);
  const {next, from} = sequence(steps, 0, 61, out(start));
  if (from) {
    const end = node({kind: "boundary", title: "End", state: from.status ?? "active"}, 0, next, 138, 37);
    connect(from, end);
  }
  return {nodes, edges, width: right + 22, height: bottom + 16};
}

export function drawChart(canvas, layout) {
  const dpr = window.devicePixelRatio || 1;
  const styles = getComputedStyle(canvas);
  const labelFont = `500 13px ${styles.getPropertyValue("--ui-font").trim()}`;
  const labelBackground = styles.getPropertyValue("--canvas").trim();
  const edgeColors = {active: "#80dfbe", inactive: "#65758b", runtime: "#e9bf81"};
  // Tile the edges vertically so long scripts stay within browser canvas limits.
  const tile = 1200;
  for (let top = 0; top < layout.height; top += tile) {
    const height = Math.min(tile, layout.height - top);
    const layer = document.createElement("canvas");
    layer.width = Math.round(layout.width * dpr);
    layer.height = Math.round(height * dpr);
    layer.style.cssText = `top:${top}px;width:${layout.width}px;height:${height}px;`;
    canvas.append(layer);
    const ctx = layer.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.translate(0, -top);
    ctx.font = labelFont;
    for (const {points, status, label, arrow} of layout.edges) {
      if (points.every(([, y]) => y < top - 24) || points.every(([, y]) => y > top + height + 24)) continue;
      ctx.strokeStyle = edgeColors[status] ?? edgeColors.active;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = status === "active" ? 1.65 : 1.15;
      ctx.setLineDash(status === "inactive" || status === "runtime" ? [4, 4] : []);
      ctx.beginPath();
      points.forEach(([x, y], index) => index ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      ctx.stroke();
      const [x, y] = points.at(-1);
      const origin = points.findLast(([px, py]) => px !== x || py !== y);
      if (arrow && origin) {
        const angle = Math.atan2(y - origin[1], x - origin[0]);
        ctx.beginPath();
        ctx.moveTo(x, y);
        for (const offset of [-.48, .48]) ctx.lineTo(x - 8 * Math.cos(angle + offset), y - 8 * Math.sin(angle + offset));
        ctx.closePath();
        ctx.fill();
      }
      if (label) {
        const [[left, start], [next]] = points;
        const horizontal = left !== next;
        const posX = left + (horizontal ? 8 : 7);
        const posY = start + (horizontal ? -5 : 16);
        const width = ctx.measureText(label).width;
        ctx.fillStyle = labelBackground;
        ctx.fillRect(posX - 2, posY - 13, width + 4, 17);
        ctx.fillStyle = status === "inactive" ? "#aab9ce" : (edgeColors[status] ?? edgeColors.active);
        ctx.fillText(label, posX, posY);
      }
    }
  }
}
