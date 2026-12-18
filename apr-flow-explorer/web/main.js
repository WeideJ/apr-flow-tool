import {layoutChart, drawChart} from "./chart.js";
import {createNoteEditor, createNoteIndex} from "./notes.js";
import {createImpactReport} from "./impact.js";

const $ = (selector, parent = document) => parent.querySelector(selector);
const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
const escape = (value = "") => String(value).replace(/[&<>"']/g, char => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[char]);
const filename = path => path?.split("/").at(-1) ?? "";
const icon = name => `<span class="icon i-${name}" aria-hidden="true"></span>`;
const dataset = (name, value) => `data-${name}="${escape(value)}"`;

const stageInfo = {
  setup: ["Environment setup", "準備流程環境", "建立執行流程需要的環境與 log 目錄。"],
  init_design: ["Design initialization", "設計初始化", "匯入 netlist、設計 constraints 與參考庫，建立 floorplan 和供電網路。"],
  place_opt: ["Placement optimization", "佈局與最佳化", "放置 standard cell，並改善時序與壅塞。"],
  clock_opt_cts: ["Clock tree synthesis", "時鐘樹合成", "建立時鐘樹，讓時鐘訊號能分配到各個暫存器。"],
  clock_opt_opto: ["Post-CTS optimization", "時鐘後最佳化", "依實際時鐘傳遞結果改善時序。"],
  route_auto: ["Automatic routing", "自動繞線", "依元件位置與製程規則建立訊號線。"],
  route_opt: ["Post-route optimization", "繞線後最佳化", "利用繞線資訊修正時序、設計規則與實體問題。"],
  chip_finish: ["Chip finishing", "實體收尾", "執行實體設計的收尾與清理。"],
  icv_in_design: ["In-design physical verification", "設計內實體驗證", "依設定整合 IC Validator 的檢查或修正。"],
  all: ["Complete main flow", "完成主流程", "依 Makefile 的 all 目標完成其前置階段。"],
  write_data: ["Export design data", "匯出設計資料", "從設定指定的 block 匯出下游需要的資料。"],
  redhawk_in_design_pnr: ["RedHawk power analysis", "RedHawk 電源分析"], eco_opt: ["ECO optimization", "ECO 最佳化"],
  pt_eco: ["PrimeTime ECO", "PrimeTime ECO"], pt_eco_incremental_1: ["Incremental ECO, step 1", "增量 ECO · 第一階段"],
  pt_eco_incremental_2: ["Incremental ECO, step 2", "增量 ECO · 第二階段"],
  fm: ["Formality equivalence check", "Formality 等價檢查"], vc_lp: ["Low-power verification", "低功耗驗證"],
  export: ["Export hierarchical design", "匯出階層設計"], write_data_for_etm: ["Export ETM data", "匯出 ETM 資料"],
  summary: ["Flow summary", "流程結果摘要"],
  split_constraints: ["Split design constraints", "拆分設計限制"], init_dp: ["Design planning setup", "設計規劃初始化"],
  pre_shaping: ["Shaping setup", "形狀規劃準備"], place_io: ["I/O placement", "放置 I/O"],
  shaping: ["Block shaping", "規劃區塊形狀"], placement: ["Placement planning", "規劃元件位置"],
  create_power: ["Power grid creation", "建立供電網路"], clock_trunk_planning: ["Clock trunk planning", "規劃時鐘主幹"],
  place_pins: ["Pin placement", "規劃接腳"], pre_timing: ["Timing analysis setup", "時序分析準備"],
  timing_estimation: ["Timing estimation", "時序估算"], budgeting: ["Timing budgeting", "分配時序預算"],
};

const state = {
  data: null, flow: null, stage: null, entry: "", file: "", detail: null, view: "tcl", panel: "details",
  openPanel: false, fileSearch: "", groups: new Set(["setup"]), simulateSearch: "", limitSettings: true,
  overrides: {}, line: null, nodeOffset: null, expanded: new Set(), allEdges: false, zoom: 1,
  request: 0, error: "", asset: null, callers: [], viewport: null, chart: null, pendingLocation: null,
  tracePath: [], traceData: null, traceKey: null, traceRequest: 0, traceError: "",
};

const graph = $("#graph-content");
const scrolling = $("#graph-scroll");
const side = $("#inspector");
const inspector = $("#inspector-content");
const labels = {active: "啟用", inactive: "未啟用", runtime: "執行時決定"};
const settingsOrder = ["INIT_DESIGN_INPUT", "TCL_FLOORPLAN_FILE", "TCL_PG_CREATION_FILE", "DESIGN_STYLE", "DESIGN_NAME"];
const previousPages = [], nextPages = [];
const searches = {
  graph: {query: "", results: [], index: -1},
  source: {query: "", results: [], index: -1},
};
let simTimer;
let graphFrame;
let renderedSourceContent;

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "無法讀取專案。");
  return data;
}

function announce(message) {
  $("#announcer").textContent = message;
}

const notes = createNoteEditor(requestJson, escape, announce);
const openNoteIndex = createNoteIndex(requestJson, escape, note => {
  if (note.node.startsWith("target:")) {
    const stage = note.node.slice(7);
    const flow = state.data.flows.find(item => item.file === note.file && item.targets[stage]);
    if (flow) visitLocation({file: note.file, flow, stage, entry: flow.targets[stage].script ?? "", view: "flow", line: note.line});
  } else locateTcl(note.file, note.line, Number(note.node.slice(4)));
});
const impact = createImpactReport(requestJson, escape, row => {
  const context = row.contexts?.find(item => item.flow === state.flow.id && item.stage === state.stage)
    ?? row.contexts?.find(item => item.flow === state.flow.id) ?? row.contexts?.[0];
  locateTcl(row.file, row.line, row.offset, context);
});

function noteTrigger(key, attributes = "") {
  return `<button type="button" class="note-trigger" data-action="node-notes" ${dataset("note-node", key)} ${attributes}>筆記</button>`;
}

function openNodeNotes(button) {
  if (button.dataset.noteStage) {
    notes.open({file: state.flow.file, node: button.dataset.noteNode},
      `${filename(state.flow.file)} · ${button.dataset.noteStage}`);
    return;
  }
  const key = button.dataset.noteMembers ? notes.firstAnnotated(button.dataset.noteMembers.split(" ")) : button.dataset.noteNode;
  const location = chartLocations().find(({step}) => `tcl:${step.offset}` === key);
  if (!location) return;
  const {step} = location;
  const label = step.kind === "source" ? `source ${filename(step.path) || step.expression}` : step.title ?? step.command;
  notes.open({file: state.file, node: key}, `${filename(state.file)} · L${step.line} · ${label}`);
}

function renderNav() {
  const {main, targets} = state.flow;
  $("#flow-nav").innerHTML = main.filter(name => targets[name].script).map(name => {
    const selected = name === state.stage;
    return `<button class="target-link ${selected ? "selected" : ""}" data-action="stage" ${dataset("stage", name)} aria-current="${selected}">${escape(name)}</button>`;
  }).join("");
}

function renderFiles() {
  const categories = [
    ["setup", "rm_setup", path => path.includes("/rm_setup/")],
    ["project", "專案腳本", path => /^icc2\/[^/]+$/.test(path)],
    ["pnr", "P&R 腳本", path => path.includes("/rm_icc2_pnr_scripts/")],
    ["dp", "Design Planning", path => path.includes("/rm_icc2_dp_scripts/")],
    ["lynx", "Lynx 整合", path => path.includes("/rm_in_lynx/")],
    ["other", "其他 Tcl", () => true],
  ];
  const query = state.fileSearch.trim().toLowerCase();
  const files = state.data.files.filter(path => path.toLowerCase().includes(query));
  const assigned = new Set();
  $("#file-count").textContent = files.length;
  $(".file-nav").classList.toggle("searching", Boolean(query));
  $("#file-tree").innerHTML = categories.map(([id, name, test]) => {
    const members = files.filter(path => !assigned.has(path) && test(path));
    members.forEach(path => assigned.add(path));
    if (!members.length) return "";
    const isOpen = !!query || state.groups.has(id);
    return `<button data-action="group" ${dataset("group", id)} class="tree-heading" aria-expanded="${isOpen}">
      <span class="tree-chevron" aria-hidden="true"></span>${icon("folder")}<span>${name}</span><span class="count">${members.length}</span></button>
      ${isOpen ? members.map(path => `<button data-action="file" ${dataset("file", path)} title="${escape(path)}" class="file-button ${state.file === path ? "selected" : ""}">${icon("file")}<span>${escape(filename(path))}</span></button>`).join("") : ""}`;
  }).join("") || '<p class="empty">找不到符合的 Tcl。</p>';
}

function renderHeader() {
  const inFlow = state.view === "flow";
  $("#view-title").textContent = inFlow ? `${state.flow.name} Makefile` : filename(state.file);
  $("#view-description").textContent = inFlow ? "依 Makefile 的前置目標排列。點選目標開啟 Tcl。" : "";
  $("#breadcrumb").innerHTML = `<button data-action="flow-view">${escape(state.data.project)}</button><span aria-hidden="true">/</span>
    <button data-action="makefile" title="檢視 ${escape(state.flow.file)}">${escape(filename(state.flow.file))}</button>
    ${!inFlow && state.callers.length ? `<span aria-hidden="true">/</span><button data-action="back-tcl">返回 ${escape(filename(state.callers.at(-1).file))}</button>` : ""}`;
  $('[data-action="page-back"]').disabled = !previousPages.length;
  $('[data-action="page-forward"]').disabled = !nextPages.length;
  $('[data-action="flow-view"][role="tab"]').setAttribute("aria-selected", inFlow);
  $('[data-action="tcl-view"]').setAttribute("aria-selected", !inFlow);
  $('[data-action="tcl-view"]').disabled = !state.file?.endsWith(".tcl") && !state.entry;
  const count = Object.keys(state.overrides).length;
  const badge = $("#simulation-count");
  badge.textContent = count;
  badge.hidden = !count;
}

function renderToolbar() {
  $("#graph-controls").innerHTML = `${state.view === "flow" ? `<button data-action="edges" aria-pressed="${state.allEdges}">所有依賴</button>` : ""}
       <button data-action="zoom-out" aria-label="縮小流程圖" ${state.zoom <= .6 ? "disabled" : ""}>−</button>
       <button data-action="reset-zoom" class="zoom-value" aria-label="重設縮放">${Math.round(state.zoom * 100)}%</button>
       <button data-action="zoom-in" aria-label="放大流程圖" ${state.zoom >= 1.5 ? "disabled" : ""}>+</button>`;
}

function stageCard(name) {
  const target = state.flow.targets[name];
  const selected = state.stage === name;
  return `<div class="stage-wrap" ${dataset("node", name)}>
    <button class="stage-card ${selected ? "selected" : ""} ${target.script ? "" : "utility"}" data-action="stage" ${dataset("stage", name)} aria-pressed="${selected}">
      <span class="stage-text"><strong>${escape(name)}</strong><small>${escape(stageInfo[name]?.[0] ?? "Makefile target")}</small></span>
    </button>${noteTrigger(`target:${name}`, dataset("note-stage", name))}</div>`;
}

function renderFlow() {
  const {main, optional} = state.flow;
  graph.style.zoom = state.zoom;
  graph.innerHTML = `<canvas class="connections" aria-hidden="true"></canvas><div class="stage-lanes">
    <section class="lane" aria-label="Main Flow"><h2 class="lane-heading"><i class="dot mint"></i>Main Flow<span class="count">${main.length}</span></h2>${main.map(stageCard).join("")}</section>
    <section class="lane optional" aria-label="Optional Targets"><h2 class="lane-heading"><i class="dot purple"></i>Optional Targets<span class="count">${optional.length}</span></h2>${optional.map(stageCard).join("")}</section>
    </div>`;
  $("#graph-footer").innerHTML = '<div class="legend"><span><i class="dot mint"></i>Main Flow</span><span><i class="dot purple"></i>Optional Targets</span><span><i class="dashed-line"></i>Dependencies</span></div><span>拖曳空白處平移</span>';
  scheduleWires();
  rebuildGraphSearch();
  notes.setPage(state.flow.file);
}

function dependsOn(targets, stage, dep, visited = new Set()) {
  if (!targets[stage] || visited.has(stage)) return false;
  visited.add(stage);
  return targets[stage].deps.some(name => name === dep || dependsOn(targets, name, dep, visited));
}

function scheduleWires() {
  cancelAnimationFrame(graphFrame);
  graphFrame = requestAnimationFrame(drawWires);
}

function drawWires() {
  const canvas = $(".connections", graph);
  if (!canvas) return;
  const bounds = graph.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const lanes = $(".stage-lanes", graph).getBoundingClientRect();
  const width = Math.max(graph.clientWidth, Math.ceil((lanes.right - bounds.left) / state.zoom + 8));
  const height = graph.offsetHeight;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const {main, optional, targets} = state.flow;
  const positions = new Map($$("[data-node]", graph).map(node => {
    const rect = node.getBoundingClientRect();
    return [node.dataset.node, {x: (rect.left - bounds.left) / state.zoom, y: (rect.top - bounds.top) / state.zoom,
      w: rect.width / state.zoom, h: rect.height / state.zoom}];
  }));
  for (const stage of [...main, ...optional]) {
    for (const dep of targets[stage].deps) {
      const from = positions.get(dep);
      const to = positions.get(stage);
      if (!from || !to) continue;
      const sameLane = Math.abs(from.x - to.x) < 3;
      const sameGroup = main.includes(stage) === main.includes(dep);
      const redundant = targets[stage].deps.some(other => other !== dep && dependsOn(targets, other, dep));
      if (!state.allEdges && (redundant || !sameGroup)) continue;
      const adjacent = sameGroup && sameLane && to.y - from.y - from.h < 26 && from.y < to.y;
      const mainEdge = main.includes(stage) && main.includes(dep);
      const color = mainEdge ? (adjacent ? "#649b8f" : "#4b6a71") : "#7c70ad";
      let points;
      if (adjacent) {
        points = [[from.x + from.w / 2, from.y + from.h], [to.x + to.w / 2, to.y - 1]];
      } else if (sameLane) {
        const track = Math.max(2, from.x - (mainEdge ? 10 : 13));
        points = [[from.x, from.y + from.h / 2], [track, from.y + from.h / 2], [track, to.y + to.h / 2], [to.x - 1, to.y + to.h / 2]];
      } else {
        const gap = from.x + from.w + (to.x - from.x - from.w) / 2;
        points = [[from.x + from.w, from.y + from.h / 2], [gap, from.y + from.h / 2], [gap, to.y + to.h / 2], [to.x - 1, to.y + to.h / 2]];
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = adjacent ? 1.4 : 1.15;
      ctx.setLineDash(adjacent && mainEdge ? [] : [3, 3]);
      ctx.beginPath();
      points.forEach(([x, y], index) => index ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      ctx.stroke();
      const [x, y] = points.at(-1);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, y);
      if (adjacent) { ctx.lineTo(x - 3.6, y - 5); ctx.lineTo(x + 3.6, y - 5); }
      else { ctx.lineTo(x - 5, y - 3.6); ctx.lineTo(x - 5, y + 3.6); }
      ctx.fill();
    }
  }
}

function linkLabel(link) {
  if (link.availability === "empty") return "未設定";
  if (link.state !== "active") return labels[link.state];
  if (link.availability === "missing" && link.kind !== "輸出檔案") return "檔案未找到";
  if (link.availability === "dynamic" || link.availability === "external") return "未能解析路徑";
  return labels.active;
}

function chartNode(node, index, sourceLines) {
  const position = `left:${node.x - node.width / 2}px;top:${node.y}px;width:${node.width}px;height:${node.height}px`;
  const options = node.appOptions;
  const box = `class="chart-node ${node.kind} ${node.state}${options ? " app-options" : ""}" ${dataset("line", node.line ?? "")} ${dataset("node-index", index)} style="${position}"`;
  if (node.kind === "join") return `<span ${box} aria-hidden="true"></span>`;
  if (node.kind === "boundary") return `<div ${box}>${node.title}</div>`;
  if (node.kind === "details") {
    const commands = [...new Set(node.items.map(item => item.command))].join(" / ");
    const members = node.items.map(item => `tcl:${item.offset}`).join(" ");
    return `<div ${box}><button class="chart-disclosure" data-action="chart-node" ${dataset("index", index)} aria-expanded="${node.expanded}" title="${node.expanded ? "收合指令" : "展開指令"}">Details · ${escape(commands)} <small>(${node.items.length})</small></button>
      ${!node.expanded ? noteTrigger(`tcl:${node.offset}`, dataset("note-members", members)) : ""}
      ${node.expanded ? `<div class="chart-instructions">${node.items.map(item => {
        const code = escape(sourceLines[item.line - 1]?.trim() || item.command);
        return `<div class="chart-instruction"><button data-action="chart-line" ${dataset("offset", item.offset)} title="${code}"><code>${code}</code><small>L${item.line}</small></button>${noteTrigger(`tcl:${item.offset}`)}</div>`;
      }).join("")}</div>` : ""}</div>`;
  }
  const decision = node.kind === "decision" || node.kind === "loop";
  let label = node.kind === "source" ? `source ${node.title}` : node.title;
  let shape;
  if (options) {
    const heading = `${node.command} ${options.flag}`;
    label = [heading, ...options.rows].join("\n");
    shape = `<span class="app-option-header"><code>${escape(heading)}</code><small class="chart-line-number">L${node.line}</small></span>
      <span class="app-option-rows">${options.rows.map(row => `<code>${escape(row)}</code>`).join("")}</span>`;
  } else if (decision) {
    shape = `<span class="diamond-label">${node.kind === "loop" ? `<small>${escape(node.command)}</small>` : ""}<code>${escape(node.title)}</code></span>`;
  } else if (node.kind === "source") {
    shape = `<small class="chart-line-number">source · L${node.line}</small><code>${escape(node.title)}</code>`;
  } else {
    shape = `<code>${escape(node.kind === "terminal" && ["exit", "return"].includes(node.command) ? `End · ${node.command}` : node.title)}</code><small class="chart-line-number">L${node.line}</small>`;
  }
  const notePosition = `style="top:${node.y - 9}px;right:auto;left:${node.x + node.width / 2 - 35}px"`;
  return `<button ${box} data-action="chart-node" ${dataset("index", index)} aria-pressed="false" title="${escape(node.path || label)}" aria-label="${escape(label)}，第 ${node.line} 行，${labels[node.state]}">${shape}</button>${noteTrigger(`tcl:${node.offset}`, notePosition)}`;
}

function renderChart() {
  graph.style.zoom = state.zoom;
  $("#graph-footer").innerHTML = '<div class="legend"><span><i class="dot mint"></i>Active Path</span><span><i class="dashed-line"></i>Inactive Path</span><span><i class="dot amber"></i>Runtime-Dependent</span></div><span>拖曳空白處平移</span>';
  if (state.error || !state.detail || state.detail.path !== state.file) {
    state.chart = null;
    graph.innerHTML = `<p class="empty ${state.error ? "error" : ""}">${escape(state.error || "正在分析 Tcl 流程…")}</p>`;
    rebuildGraphSearch();
    return;
  }
  state.chart = layoutChart(state.detail.steps, state.expanded);
  const {nodes, width, height} = state.chart;
  const sourceLines = state.detail.content.split("\n");
  graph.innerHTML = `${state.detail.context === "preview" ? '<p class="preview-note">目前模擬路徑未載入這份腳本。此圖為腳本預覽。</p>' : ""}
    <div class="tcl-chart" style="width:${width}px;height:${height}px"><div class="chart-edges" aria-hidden="true"></div>${nodes.map((node, index) => chartNode(node, index, sourceLines)).join("")}</div>`;
  drawChart($(".chart-edges", graph), state.chart);
  paintChartSelection();
  rebuildGraphSearch();
  notes.setPage(state.file);
}

function renderGraph() {
  renderHeader();
  renderToolbar();
  if (state.view === "flow") renderFlow();
  else renderChart();
}

const tclCodeTokens = /(?<string>"(?:\\.|[^"\\])*")|(?<var>\$(?:\{[^}]+\}|[\w:]+))|(?<keyword>\b(?:set|if|elseif|else|source|proc|foreach|return|read_sdc|read_verilog|copy_block)\b)/g;
const makeAssignment = /^ *(?<var>[\w.-]+)[ \t]*(?<operator>:{1,3}=|[+?!]?=)/d;
const makeDirective = /^ *(?<keyword>-?include|sinclude|ifeq|ifneq|ifdef|ifndef|else|endif|override|export|unexport|private|define|endef|undefine|vpath)(?=[ \t(]|$)(?![ \t]*[:=])/d;
const makeRule = /^ *(?<target>[^\s#:;=](?:[^#:;=]*[^\s#:;=])?)\s*(?<operator>::?)(?![:=])/d;
const makeCommand = /^\t[ \t]*[@+-]*[ \t]*(?<command>[\w./-]+)/d;
const makeCodeTokens = /(?<escaped>\\.)|(?<comment>#.*)|(?<var>\$\((?:[^()]|\([^()]*\))*\)|\$\{(?:[^{}]|\{[^{}]*\})*\}|\$\$\w*|\$[\w@<^*%?+|])|(?<string>"(?:\\.|[^"\\])*"|'[^']*'|`(?:\\.|[^`\\])*`)|(?<operator>\|\||&&|[|;])|(?<word>[^\s#$"'`\\|;&]+)/g;

function* makefileCodeTokens(line) {
  const recipe = line.startsWith("\t");
  const head = recipe ? makeCommand.exec(line) : makeAssignment.exec(line) ?? makeDirective.exec(line) ?? makeRule.exec(line);
  if (head) {
    for (const [style, range] of Object.entries(head.indices.groups)) {
      if (range) yield [style, ...range];
    }
  }

  let inDependencies = Boolean(head?.groups.target);
  let inRecipe = recipe;
  let expectCommand = recipe && !head;
  const offset = head?.[0].length ?? 0;
  for (const match of line.slice(offset).matchAll(makeCodeTokens)) {
    let style = Object.keys(match.groups).find(name => match.groups[name] !== undefined);
    const operator = match.groups.operator;
    if (operator === ";" && inDependencies) {
      inDependencies = false;
      inRecipe = true;
    }
    if (operator && inRecipe) expectCommand = true;
    if (style === "word") {
      style = expectCommand ? "command" : inDependencies ? "dependency" : null;
    }
    if (!operator) expectCommand = false;
    if (style && style !== "escaped") yield [style, offset + match.index, offset + match.index + match[0].length];
  }
}

function* sourceCodeTokens(line, syntax) {
  if (syntax === "makefile") {
    yield* makefileCodeTokens(line);
    return;
  }
  for (const match of line.matchAll(tclCodeTokens)) {
    const style = Object.keys(match.groups).find(name => match.groups[name] !== undefined);
    yield [style, match.index, match.index + match[0].length];
  }
}

function codeText(line, syntax, hits = []) {
  function fragment(start, end) {
    if (start === end) return "";
    let position = start;
    let text = "";
    for (const hit of hits) {
      if (hit.end <= start) continue;
      if (hit.start >= end) break;
      const left = Math.max(start, hit.start);
      const right = Math.min(end, hit.end);
      text += escape(line.slice(position, left));
      text += `<mark ${dataset("search-hit", hit.index)}>${escape(line.slice(left, right))}</mark>`;
      position = right;
    }
    return text + escape(line.slice(position, end));
  }
  if (line.trimStart().startsWith("#")) return fragment(0, line.length);
  let end = 0;
  let output = "";
  for (const [style, start, stop] of sourceCodeTokens(line, syntax)) {
    output += fragment(end, start);
    output += `<span class="code-${style}">${fragment(start, stop)}</span>`;
    end = stop;
  }
  return output + fragment(end, line.length);
}

function sourceMarkup(content, path) {
  const lines = content.split("\n");
  const isTcl = path.endsWith(".tcl");
  const syntax = isTcl ? "tcl" : "makefile";
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return `<div class="source" aria-label="原始碼" ${dataset("file", path)} ${dataset("syntax", syntax)}><div class="source-head"><div class="source-caption"><span>${isTcl ? "TCL" : "MAKEFILE"} · ${lines.length} 行</span>
    <button data-action="open-child" hidden>開啟子 Tcl</button></div>${searchMarkup("source", isTcl ? "搜尋目前 Tcl" : "搜尋 Makefile")}</div>
    <pre class="code-block">${lines.map((line, i) => {
      const number = i + 1;
      const gutter = isTcl ? `<button class="line-no" data-action="code-line" ${dataset("line", number)} aria-label="定位第 ${number} 行的流程節點">${number}</button>`
        : `<span class="line-no" aria-hidden="true">${number}</span>`;
      return `<span class="code-line ${line.trimStart().startsWith("#") ? "comment" : ""}" ${dataset("line", number)}>${gutter}<span class="code-text">${codeText(line, syntax)}</span></span>`;
    }).join("")}</pre></div>`;
}

function referenceMarkup(links) {
  const items = links.map((link, index) => [link, index]).filter(([link]) => link.state === "active" && link.path);
  if (!items.length) return "";
  return `<div class="detail-section"><h3>目前引用</h3>${items.map(([link, index]) => `<button class="reference-button" data-action="relation" ${dataset("index", index)}><code>${escape(filename(link.path))}</code><small>L${link.line}</small></button>`).join("")}</div>`;
}

function renderDetails() {
  const target = state.flow.targets[state.stage];
  const info = stageInfo[state.stage];
  const stageMode = state.view === "flow" && state.stage && (state.file === target?.script || state.file === state.flow.file);
  const path = state.file;
  const detail = state.detail?.path === path ? state.detail : null;
  const setup = state.data.settings.find(setting => setting.name === "INIT_DESIGN_INPUT");
  const asset = state.asset;
  const quick = state.flow.id === "pnr" && (state.stage === "init_design" || path?.endsWith("/init_design.tcl")) && setup;
  if (!path) {
    inspector.innerHTML = '<p class="empty">選擇一個階段或 Tcl 檔案以查看詳情。</p>';
    return;
  }
  const existing = $(".source", inspector);
  const sameFile = detail && existing?.dataset.file === path;
  const source = sameFile && detail.content === renderedSourceContent ? existing : null;
  const sourceScroll = sameFile ? {top: existing.scrollTop, left: existing.scrollLeft} : null;
  inspector.innerHTML = `<div class="detail-title"><h2>${escape(stageMode ? state.stage : filename(path))}</h2></div>
    ${stageMode && info ? `<p class="detail-summary">${escape(info[2] ?? info[1])}</p>` : ""}<p class="detail-path">${escape(path)}</p>
    ${stageMode && target?.deps.length ? `<section class="detail-section"><h3>前置目標</h3><div class="chips">${target.deps.map(dep => state.flow.targets[dep] ? `<button class="chip" data-action="stage" ${dataset("stage", dep)}>${escape(dep)}</button>` : `<span class="chip">${escape(dep)}</span>`).join("")}</div></section>` : ""}
    ${asset ? `<section class="detail-section"><div class="detail-heading"><h3>${escape(asset.kind)}</h3><button class="link-button" data-action="close-asset">收合</button></div><p class="detail-path">${escape(asset.path || asset.expression)}</p><p class="section-note">${escape(linkLabel(asset))} · ${escape(asset.command)} · L${asset.line}</p></section>` : ""}
    ${quick ? `<button class="quick-sim" data-action="setting" ${dataset("setting", setup.name)}><code>${escape(setup.name)}</code><span>${escape(state.overrides[setup.key] ?? setup.default)}</span></button>` : ""}
    <section class="detail-section"><div class="detail-heading"><h3>原始碼</h3><small class="source-location"></small></div>
    ${source ? '<div class="source-slot"></div>' : detail ? sourceMarkup(detail.content, path) : `<p class="empty ${state.error ? "error" : ""}">${escape(state.error || "讀取中…")}</p>`}</section>
    ${state.view === "tcl" && detail ? referenceMarkup(detail.links) : ""}`;
  if (source) $(".source-slot", inspector).replaceWith(source);
  if (sourceScroll) $(".source", inspector).scrollTo(sourceScroll.left, sourceScroll.top);
  renderedSourceContent = detail?.content;
  renderSourceSearch();
  paintSourceSelection(true);
}

function settingField(setting, inTrace = false) {
  const selected = state.overrides[setting.key] ?? setting.default;
  const options = [...new Set([setting.default, ...setting.choices])];
  const changed = Object.hasOwn(state.overrides, setting.key);
  const inputId = escape(`sim-${setting.key}`);
  const field = options.length >= 2 && options.includes(selected)
    ? `<select id="${inputId}" ${dataset("override", setting.key)}>${options.map(choice => `<option value="${escape(choice)}" ${choice === selected ? "selected" : ""}>${escape(choice || "（空值）")}</option>`).join("")}</select>`
    : `<input id="${inputId}" type="text" ${dataset("override", setting.key)} value="${escape(selected)}" maxlength="1000" placeholder="（空值）" autocomplete="off" spellcheck="false">`;
  return `<div class="sim-field ${changed ? "changed" : ""}"><div class="sim-field-heading">
    <label for="${inputId}">${inTrace ? '<span class="sim-field-name">模擬值</span>' : `<code class="sim-field-name">${escape(setting.name)}</code>`}<small>${escape(filename(setting.file))} · L${setting.line}</small></label>
    ${inTrace ? "" : `<button class="link-button" data-action="trace-setting" ${dataset("setting", setting.key)} aria-label="追蹤 ${escape(setting.name)}">追蹤變數</button>`}</div>
    ${field}
    ${inTrace ? "" : `<p class="default-value">原始值 ${setting.default ? `<code>${escape(setting.default)}</code>` : "（空值）"}</p>`}</div>`;
}

function renderSettings() {
  const query = state.simulateSearch.trim().toLowerCase();
  const stageConfig = state.flow.config;
  const settings = state.data.settings.filter(item => filename(item.file) === stageConfig || filename(item.file) === "icc2_common_setup.tcl")
    .filter(item => `${item.name} ${filename(item.file)}`.toLowerCase().includes(query))
    .sort((a, b) => {
      const index = item => settingsOrder.includes(item.name) ? settingsOrder.indexOf(item.name) : settingsOrder.length;
      return index(a) - index(b) || a.name.localeCompare(b.name);
    });
  const visible = state.limitSettings ? settings.slice(0, 25) : settings;
  $("#settings-list").innerHTML = visible.map(item => settingField(item)).join("") || '<p class="empty">沒有相符的設定。</p>';
  if (settings.length > visible.length) {
    $("#settings-list").insertAdjacentHTML("beforeend", `<button class="button sim-toggle" data-action="all-settings">顯示全部 ${settings.length} 項</button>`);
  }
}

function renderSimulation() {
  const current = state.tracePath.at(-1);
  const setting = current && state.data.settings.find(item => item.key === current.setting);
  const path = current ? `<nav class="trace-path" aria-label="變數追蹤路徑">
    <button class="link-button" data-action="trace-back" data-index="-1">模擬變數</button>
    ${state.tracePath.map((item, index) => `<span aria-hidden="true">›</span>${index === state.tracePath.length - 1
      ? `<code aria-current="page" tabindex="-1">${escape(item.name)}</code>`
      : `<button class="link-button" data-action="trace-back" ${dataset("index", index)}>${escape(item.name)}</button>`}`).join("")}</nav>` : "";
  const controls = Object.keys(state.overrides).length ? "" : "disabled";
  inspector.innerHTML = `<div class="sim-head"><h2>情境設定</h2><div class="sim-actions">
    <button class="button" data-action="view-impact" ${controls}>查看影響</button>
    <button class="link-button" data-action="reset-settings" ${controls}>還原全部</button></div></div>
    <p class="section-note">本次模擬套用於 <code>icc2/rm_setup/</code>。改值後會重新判斷 Tcl 分支。</p>
    ${current ? `${path}<section id="trace-details" aria-label="變數定義與引用"></section>${setting ? settingField(setting, true) : ""}`
      : `<label class="search sim-search">${icon("search")}<input type="search" id="settings-search" value="${escape(state.simulateSearch)}" aria-label="搜尋模擬變數" placeholder="搜尋變數或設定檔" autocomplete="off"></label><div id="settings-list"></div>`}`;
  if (current) {
    renderTraceDetails();
    loadSettingsTrace();
  } else renderSettings();
}

function renderTraceDetails() {
  const details = $("#trace-details", inspector);
  if (!details) return;
  const selected = state.tracePath.at(-1);
  const data = state.traceData;
  const id = selected.id ?? data?.settings[selected.setting];
  const definition = data?.definitions[id];
  if (!definition) {
    const message = state.traceError || (data ? "目前流程無法定位這份設定的定義。" : "正在追蹤變數…");
    details.innerHTML = `<p class="empty ${state.traceError ? "error" : ""}">${escape(message)}</p>`;
    return;
  }
  const value = definition.value === null ? "無法靜態解析" : definition.value || "（空值）";
  const references = definition.references.map(reference => {
    const target = data.definitions[reference.definition];
    return target ? `<button class="chip trace-reference" data-action="trace-reference" ${dataset("trace-id", reference.definition)}
      title="${escape(target.file)} · L${target.line}">${escape(reference.label)}</button>`
      : `<span class="chip trace-unresolved" title="無法在這個設定點定位定義">${escape(reference.label)} · 未定位</span>`;
  }).join("");
  details.innerHTML = `<div class="trace-definition"><h3><code>${escape(definition.name)}</code></h3>
    <p class="detail-path">${escape(definition.file)} · L${definition.line}</p>
    <dl><dt>原始表達式</dt><dd><code>${escape(definition.expression)}</code></dd>
    <dt>目前解析值</dt><dd><code>${escape(value)}</code>${definition.overridden ? '<small>使用手動模擬值</small>' : ""}</dd></dl>
    ${references ? `<h4>${definition.overridden ? "原始引用" : "引用變數"}</h4><div class="chips">${references}</div>`
      : '<p class="section-note">此定義沒有下一層變數引用。</p>'}</div>`;
}

async function loadSettingsTrace() {
  if (state.panel !== "simulation" || !state.tracePath.length) return;
  const body = JSON.stringify({flow: state.flow.id, overrides: state.overrides});
  if (state.traceKey === body) return;
  const request = ++state.traceRequest;
  state.traceKey = body;
  state.traceData = null;
  state.traceError = "";
  renderTraceDetails();
  try {
    const data = await requestJson("/api/settings/trace", {method: "POST", headers: {"Content-Type": "application/json"}, body});
    if (request !== state.traceRequest) return;
    state.traceData = data;
  } catch (error) {
    if (request !== state.traceRequest) return;
    state.traceError = error.message;
    state.traceKey = null;
  }
  renderTraceDetails();
}

function showTracePath(path) {
  state.tracePath = path;
  renderSimulation();
  inspector.scrollTop = 0;
  $(path.length ? '.trace-path [aria-current="page"]' : "#settings-search", inspector)?.focus({preventScroll: true});
}

function renderInspector() {
  $(".inspector-tabs [data-action=inspect-tab]").setAttribute("aria-selected", state.panel === "details");
  $(".inspector-tabs [data-action=simulation]").setAttribute("aria-selected", state.panel === "simulation");
  side.classList.toggle("open", state.openPanel);
  $(".mobile-details").setAttribute("aria-expanded", state.openPanel);
  if (state.panel === "simulation") renderSimulation();
  else renderDetails();
}

async function refreshFile() {
  const request = ++state.request;
  if (!state.file) return;
  try {
    const detail = await requestJson("/api/inspect", {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({flow: state.flow.id, entry: state.entry, file: state.file, overrides: state.overrides})});
    if (request !== state.request) return;
    const contentChanged = detail.content !== state.detail?.content;
    state.detail = detail;
    state.error = "";
    if (contentChanged) rebuildSourceSearch();
  } catch (error) {
    if (request !== state.request) return;
    state.error = error.message;
    state.detail = null;
  }
  if (state.view === "tcl") {
    renderChart();
    if (state.viewport) {
      scrolling.scrollTo(state.viewport.left, state.viewport.top);
      state.viewport = null;
    }
  }
  if (state.panel === "details") renderDetails();
  syncPendingLocation();
  return !state.error;
}

function currentPage(line = state.line) {
  const {file, flow, view, stage, entry, callers, expanded, zoom} = state;
  return {file, flow, view, stage, entry, callers, expanded: new Set(expanded), zoom, line,
    nodeOffset: line === state.line ? state.nodeOffset : null,
    viewport: state.viewport ?? {left: scrolling.scrollLeft, top: scrolling.scrollTop}};
}

function resolvePage(page) {
  const previousFlow = page.flow ?? state.flow;
  const flow = state.data.flows.find(item => item.id === previousFlow.id) ?? state.data.flows[0];
  if (flow === previousFlow) return page;

  const stage = Object.hasOwn(flow.targets, page.stage) ? page.stage : null;
  const entry = flow.targets[stage]?.script ?? "";
  const file = state.data.files.includes(page.file) ? page.file : flow.file;
  const callers = (page.callers ?? []).filter(caller => state.data.files.includes(caller.file));
  return {...page, flow, stage, entry, file, callers, view: file === flow.file ? "flow" : page.view,
    line: file === flow.file ? flow.targets[stage]?.line ?? null : null, nodeOffset: null, expanded: new Set(),
    viewport: file === page.file ? page.viewport : null};
}

async function reloadProject(button) {
  const status = $("#reload-status");
  button.disabled = true;
  status.hidden = false;
  status.classList.remove("error");
  status.textContent = "正在重新載入專案…";
  try {
    const data = await requestJson("/api/project/reload", {method: "POST"});
    const previous = currentPage();
    const initialTrace = state.tracePath[0];
    state.data = data;
    state.overrides = Object.fromEntries(data.settings.filter(({key, default: value}) =>
      Object.hasOwn(state.overrides, key) && state.overrides[key] !== value)
      .map(({key}) => [key, state.overrides[key]]));
    const page = resolvePage(previous);
    Object.assign(state, page, {asset: null, error: "", pendingLocation: null, traceKey: null, traceData: null, traceError: ""});
    if (page.view === "flow") state.viewport = null;
    state.tracePath = data.settings.some(setting => setting.key === initialTrace?.setting) ? [initialTrace] : [];
    state.traceRequest++;
    clearTimeout(simTimer);
    $("#project-name").textContent = data.project;
    renderNav();
    renderFiles();
    if (page.view === "flow") {
      renderGraph();
      if (!page.viewport) scrolling.scrollTo(0, 0);
    } else renderHeader();
    if (state.panel === "simulation" || page.file !== previous.file) renderInspector();
    impact.schedule(state.overrides, {force: true});
    if (await refreshFile() === false) throw new Error(state.error);
    status.textContent = page.file !== previous.file && previous.file !== previous.flow.file
      ? "專案已重新載入。原 Tcl 已移除，已切換至 Makefile 流程。" : "專案已重新載入。";
  } catch (error) {
    status.classList.add("error");
    status.textContent = `無法重新載入專案：${error.message}`;
  } finally {
    button.disabled = false;
  }
}

function displayPage(page) {
  const {file, view = "tcl", stage, entry, callers = [], line = null, viewport = null,
    expanded = new Set(), nodeOffset = null, zoom = state.zoom, flow = state.flow, location = null} = resolvePage(page);
  if (state.file !== file || state.entry !== entry || state.flow !== flow) state.detail = null;
  Object.assign(state, {file, flow, view, stage, entry, callers, line, expanded: new Set(expanded), nodeOffset, zoom, pendingLocation: location});
  state.viewport = view === "tcl" && !state.detail ? viewport : null;
  state.asset = null;
  state.error = "";
  state.panel = "details";
  for (const search of Object.values(searches)) Object.assign(search, {query: "", results: [], index: -1});
  $("#graph-search").value = "";
  renderNav();
  renderFiles();
  renderGraph();
  renderInspector();
  scrolling.scrollTo(viewport?.left ?? 0, viewport?.top ?? 0);
  inspector.scrollTop = 0;
  refreshFile();
}

function visitPage(page, previous = currentPage()) {
  const view = page.view ?? "tcl";
  if (page.file === state.file && view === state.view && page.stage === state.stage && page.entry === state.entry &&
      (page.flow ?? state.flow) === state.flow) {
    if (page.location) {
      state.pendingLocation = page.location;
      state.panel = "details";
      renderInspector();
      if (state.detail) syncPendingLocation();
      else refreshFile();
    }
    return;
  }
  if (previous.file) previousPages.push(previous);
  nextPages.length = 0;
  displayPage(page);
}

function visitLocation(page, offset = null) {
  state.openPanel = true;
  visitPage({...page, location: {line: page.line, offset}});
}

function locateTcl(file, line, offset = null, context = null) {
  const flow = state.data.flows.find(item => item.id === context?.flow) ?? state.flow;
  const stage = context ? context.stage : file === state.file && state.view === "tcl" ? state.stage
    : Object.keys(flow.targets).find(name => flow.targets[name].script === file) ?? null;
  const entry = flow.targets[stage]?.script ?? "";
  visitLocation({file, flow, stage, entry, line}, offset);
}

function syncPendingLocation() {
  const request = state.pendingLocation;
  if (!request) return;
  state.pendingLocation = null;
  if (state.view === "flow") {
    const box = $$(".stage-wrap", graph).find(element => element.dataset.node === state.stage);
    if (box) revealIn(scrolling, box, {horizontal: true});
    state.line = request.line;
    paintSourceSelection(true);
    return;
  }
  const location = chartLocations().find(({step}) => step.offset === request.offset);
  if (location) focusLocation(request.line, location, true);
  else selectSourceLine(request.line, {reveal: true});
}

function turnPage(back) {
  const from = back ? previousPages : nextPages;
  const to = back ? nextPages : previousPages;
  const page = from.pop();
  if (!page) return;
  to.push(currentPage());
  displayPage(page);
}

function showStage(name) {
  const target = state.flow.targets[name];
  if (!target) return;
  visitPage({file: target.script ?? state.flow.file, stage: name, entry: target.script ?? "",
    view: target.script ? "tcl" : "flow", line: target.script ? null : target.line});
}

function followSource(path, line) {
  if (path === state.file) { showLine(line); return; }
  const caller = currentPage(line);
  visitPage({file: path, stage: state.stage, entry: state.entry, callers: [...state.callers, caller]}, caller);
}

function chartLocations() {
  if (state.view !== "tcl" || !state.chart) return [];
  return state.chart.nodes.flatMap((node, index) => {
    if (node.line == null) return [];
    return (node.items ?? [node]).map(step => ({node, index, step}));
  });
}

function selectedLocation() {
  if (state.nodeOffset === null) return undefined;
  return chartLocations().find(({step}) => step.offset === state.nodeOffset);
}

function searchMarkup(kind, label) {
  return `<div class="find-bar" role="search" aria-label="${label}" ${dataset("search", kind)}>
    <label class="find-field">${icon("search")}<input type="search" id="${kind}-search" ${dataset("search-input", kind)}
      placeholder="${label}" aria-label="${label}" autocomplete="off" spellcheck="false"></label>
    <output class="find-count" aria-live="polite"></output>
    <button class="find-button" data-action="find-previous" ${dataset("search-kind", kind)} aria-label="${label}，上一筆" title="上一筆（Shift+Enter）" disabled>↑</button>
    <button class="find-button" data-action="find-next" ${dataset("search-kind", kind)} aria-label="${label}，下一筆" title="下一筆（Enter）" disabled>↓</button>
  </div>`;
}

function renderSearchStatus(kind) {
  const bar = $(`[data-search="${kind}"]`);
  if (!bar) return;
  const {query, results, index} = searches[kind];
  $(".find-count", bar).textContent = !query.trim() ? "" : results.length ? `${index + 1} / ${results.length}` : "0 筆";
  $$(".find-button", bar).forEach(button => { button.disabled = results.length < 2; });
}

function rebuildGraphSearch() {
  const search = searches.graph;
  const selected = search.results[search.index]?.key;
  const term = search.query.trim().toLowerCase();
  search.results = [];
  if (term && state.view === "flow") {
    const {main, optional, targets} = state.flow;
    search.results = [...main, ...optional].filter(name => {
      const target = targets[name];
      return [name, ...(stageInfo[name]?.slice(0, 2) ?? []), target.script, `L${target.line}`].some(text => text?.toLowerCase().includes(term));
    }).map(stage => ({key: stage, stage}));
  } else if (term && state.chart) {
    const lines = state.detail.content.split("\n");
    search.results = chartLocations().filter(({step}) => {
      const code = lines.slice(step.line - 1, step.endLine).join(" ");
      return [step.title, step.command, step.path, step.expression, `L${step.line}`, code, ...(step.appOptions?.rows ?? [])]
        .some(text => text?.toLowerCase().includes(term));
    }).map(({step}) => ({key: `command-${step.offset}`, offset: step.offset}));
  }
  const index = search.results.findIndex(result => result.key === selected);
  search.index = index >= 0 ? index : search.results.length ? 0 : -1;
  paintGraphSearch();
}

function graphResultElements(result, locations) {
  if (result.stage) {
    const box = $$(".stage-wrap", graph).find(element => element.dataset.node === result.stage);
    return {box};
  }
  const location = locations.get(result.offset);
  const box = location && $(`[data-node-index="${location.index}"]`, graph);
  const row = box && $(`[data-offset="${result.offset}"]`, box);
  return {box, row};
}

function paintGraphSearch() {
  const search = searches.graph;
  renderSearchStatus("graph");
  $$(".find-match, .find-current", graph).forEach(element => element.classList.remove("find-match", "find-current"));
  if (!search.results.length) return;
  const locations = new Map(chartLocations().map(location => [location.step.offset, location]));
  search.results.forEach((result, index) => {
    const {box, row} = graphResultElements(result, locations);
    box?.classList.add("find-match");
    row?.classList.add("find-match");
    if (index === search.index) {
      box?.classList.add("find-current");
      row?.classList.add("find-current");
    }
  });
}

function rebuildSourceSearch() {
  const search = searches.source;
  const term = search.query.trim();
  search.results = [];
  if (term && state.detail?.path === state.file) {
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    state.detail.content.split("\n").forEach((line, index) => {
      for (const hit of line.matchAll(pattern)) {
        search.results.push({line: index + 1, start: hit.index, end: hit.index + hit[0].length, index: search.results.length});
      }
    });
  }
  search.index = search.results.length ? 0 : -1;
}

function renderSourceSearch() {
  const source = $(".source", inspector);
  if (!source) return;
  const search = searches.source;
  const input = $("#source-search", source);
  if (input.value !== search.query) input.value = search.query;
  if (source.dataset.findQuery !== search.query) {
    const rows = $(".code-block", source).children;
    const hitsByLine = new Map();
    for (const hit of search.results) {
      if (!hitsByLine.has(hit.line)) hitsByLine.set(hit.line, []);
      hitsByLine.get(hit.line).push(hit);
    }
    const affected = new Set([...$$(".search-marked", source).map(row => Number(row.dataset.line)), ...hitsByLine.keys()]);
    for (const line of affected) {
      const row = rows[line - 1];
      if (!row) continue;
      const code = $(".code-text", row);
      code.innerHTML = codeText(code.textContent, source.dataset.syntax, hitsByLine.get(line));
      row.classList.toggle("search-marked", hitsByLine.has(line));
    }
    source.dataset.findQuery = search.query;
  }
  paintSourceSearch(source);
}

function paintSourceSearch(source = $(".source", inspector)) {
  renderSearchStatus("source");
  if (!source) return;
  $$("mark.find-current", source).forEach(mark => mark.classList.remove("find-current"));
  const marks = $$(`mark[data-search-hit="${searches.source.index}"]`, source);
  marks.forEach(mark => mark.classList.add("find-current"));
  return marks[0];
}

function jumpToSearchResult(kind) {
  const search = searches[kind];
  const result = search.results[search.index];
  if (!result) return;
  if (kind === "graph") {
    const location = chartLocations().find(({step}) => step.offset === result.offset);
    if (location) focusLocation(location.step.line, location, true);
    else {
      const {box} = graphResultElements(result, new Map());
      if (box) revealIn(scrolling, box, {horizontal: true});
    }
    paintGraphSearch();
  } else {
    selectSourceLine(result.line, {reveal: true, switchView: false});
    const source = $(".source", inspector);
    const mark = paintSourceSearch(source);
    if (mark) revealIn(source, mark, {horizontal: true, insetTop: $(".source-head", source).offsetHeight,
      insetLeft: $(".line-no", source).offsetWidth});
  }
}

function updateSearch(kind, query) {
  const search = searches[kind];
  if (search.query === query) return;
  search.query = query;
  if (kind === "graph") {
    search.results = [];
    rebuildGraphSearch();
  } else {
    rebuildSourceSearch();
    renderSourceSearch();
  }
  jumpToSearchResult(kind);
}

function stepSearch(kind, direction) {
  const search = searches[kind];
  if (!search.results.length) return;
  search.index = (search.index + direction + search.results.length) % search.results.length;
  jumpToSearchResult(kind);
}

function revealIn(container, element, {horizontal = false, insetTop = 0, insetLeft = 0} = {}) {
  const frame = container.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const top = frame.top + container.clientTop + insetTop;
  const height = container.clientHeight - insetTop;
  if (box.top < top || box.bottom > top + height) {
    container.scrollTop += box.top - top - Math.max(0, (height - box.height) / 2);
  }
  const left = frame.left + container.clientLeft + insetLeft;
  const width = container.clientWidth - insetLeft;
  if (horizontal && (box.left < left || box.right > left + width)) {
    container.scrollLeft += box.left - left - Math.max(0, (width - box.width) / 2);
  }
}

function paintChartSelection(reveal = false) {
  const previous = $(".chart-node.is-selected", graph);
  if (previous) {
    previous.classList.remove("is-selected");
    if (previous.matches("button")) previous.setAttribute("aria-pressed", "false");
    $(".is-selected", previous)?.classList.remove("is-selected");
  }
  const location = selectedLocation();
  if (!location) return;
  const box = $(`[data-node-index="${location.index}"]`, graph);
  if (!box) return;
  box.classList.add("is-selected");
  if (box.matches("button")) box.setAttribute("aria-pressed", "true");
  $(`[data-offset="${location.step.offset}"]`, box)?.classList.add("is-selected");
  if (reveal) revealIn(scrolling, box, {horizontal: true});
}

function paintSourceSelection(reveal = false) {
  const source = $(".source", inspector);
  if (!source) return;
  const step = selectedLocation()?.step;
  const fallback = state.file === state.flow.file ? state.flow.targets[state.stage]?.line
    : state.detail?.links.find(link => link.state === "active")?.line;
  const focus = state.line ?? fallback;
  const first = step?.line ?? focus;
  const last = step?.endLine ?? first;
  const label = $(".source-location", inspector);
  label.textContent = first ? first === last ? `L${first}` : `L${first}–L${last}` : "";

  const openChild = $('[data-action="open-child"]', source);
  openChild.hidden = !step?.openable;
  openChild.title = step?.openable ? step.path : "";
  $("[aria-current=true]", source)?.removeAttribute("aria-current");
  $$(".code-line.focus", source).forEach(row => row.classList.remove("focus"));
  if (!focus) return;
  const rows = $(".code-block", source).children;
  for (let number = first; number <= last; number++) {
    rows[number - 1]?.classList.add("focus");
  }
  const row = rows[focus - 1];
  if (!row) return;
  row.classList.add("focus");
  $("button.line-no", row)?.setAttribute("aria-current", "true");
  if (reveal) {
    revealIn(inspector, source);
    revealIn(source, row, {insetTop: $(".source-head", source).offsetHeight});
  }
}

function showLine(line, offset = null) {
  state.line = line;
  state.nodeOffset = offset;
  state.asset = null;
  state.panel = "details";
  state.openPanel = true;
  renderInspector();
  paintChartSelection();
}

function selectChartNode(index) {
  const node = state.chart?.nodes[index];
  if (!node) return;
  if (node.kind === "details") {
    if (state.expanded.has(node.id)) state.expanded.delete(node.id);
    else state.expanded.add(node.id);
    const step = node.items.find(item => item.offset === state.nodeOffset) ?? node.items[0];
    showLine(step.line, step.offset);
    renderChart();
    $(`.chart-disclosure[data-index="${index}"]`, graph)?.focus({preventScroll: true});
  } else showLine(node.line, node.offset);
}

function selectSourceLine(line, {reveal = false, switchView = true} = {}) {
  if (switchView && state.view !== "tcl") {
    const page = currentPage();
    visitPage({...page, view: "tcl", line, nodeOffset: null, viewport: null}, page);
  }
  const locations = chartLocations();
  const matches = locations.filter(({step}) => step.line <= line && line <= step.endLine);
  const location = matches.find(({step}) => step.offset === state.nodeOffset) ??
    matches.find(({step}) => step.line === line) ?? matches.at(-1) ??
    locations.findLast(({step}) => step.line <= line && line <= step.scopeEnd);
  focusLocation(line, location, reveal);
  if (!location && switchView) announce(`第 ${line} 行沒有對應的流程節點。`);
}

function focusLocation(line, location, revealSource) {
  state.line = line;
  state.nodeOffset = location?.step.offset ?? null;
  if (location?.node.kind === "details" && !location.node.expanded) {
    state.expanded.add(location.node.id);
    renderChart();
  }
  paintChartSelection(true);
  paintSourceSelection(revealSource);
}

function applySimulation() {
  const file = state.file;
  if (state.view !== "tcl" && file?.endsWith(".tcl")) {
    previousPages.push(currentPage());
    nextPages.length = 0;
    state.view = "tcl";
    scrolling.scrollTo(0, 0);
  }
  renderGraph();
  refreshFile();
  loadSettingsTrace();
  impact.schedule(state.overrides);
  announce("模擬設定已更新，重新分析 Tcl 流程。");
}

function updateOverride(field, immediate) {
  const setting = state.data.settings.find(item => item.key === field.dataset.override);
  if (!setting) return;
  if (field.value === setting.default) delete state.overrides[setting.key];
  else state.overrides[setting.key] = field.value;
  field.closest(".sim-field").classList.toggle("changed", Object.hasOwn(state.overrides, setting.key));
  const unchanged = !Object.keys(state.overrides).length;
  $('[data-action="reset-settings"]').disabled = unchanged;
  $$("#inspector [data-action='view-impact']").forEach(button => { button.disabled = unchanged; });
  impact.schedule(state.overrides);
  clearTimeout(simTimer);
  if (immediate) applySimulation();
  else simTimer = setTimeout(applySimulation, 250);
}

function selectRelation(index) {
  const link = state.detail?.links[index];
  if (!link) return;
  if (link.kind === "載入 Tcl") {
    const location = chartLocations().find(({step}) => step.kind === "source" && step.line === link.line && step.path === link.path);
    if (location) {
      showLine(link.line, location.step.offset);
      paintChartSelection(true);
      return;
    }
  } else if (link.availability === "found" && state.data.files.includes(link.path)) {
    followSource(link.path, link.line);
    return;
  }
  state.asset = link;
  state.line = link.line;
  state.nodeOffset = null;
  state.panel = "details";
  state.openPanel = true;
  renderInspector();
  paintChartSelection();
}

document.addEventListener("click", event => {
  const button = event.target.closest("button[data-action]");
  if (!button || !state.data) return;
  const {action, stage, group, file, setting, index, line, offset} = button.dataset;
  switch (action) {
    case "reload-project": reloadProject(button); break;
    case "stage": showStage(stage); break;
    case "file":
      state.fileSearch = "";
      $("#file-search").value = "";
      visitPage({file, stage: null, entry: ""});
      break;
    case "group":
      if (state.groups.has(group)) state.groups.delete(group); else state.groups.add(group);
      renderFiles();
      break;
    case "page-back": turnPage(true); break;
    case "page-forward": turnPage(false); break;
    case "flow-view": {
      const page = currentPage();
      visitPage({...page, view: "flow", viewport: null}, page);
      break;
    }
    case "tcl-view": {
      const page = currentPage();
      const file = page.file.endsWith(".tcl") ? page.file : page.entry;
      if (file) visitPage({...page, file, view: "tcl", viewport: null}, page);
      break;
    }
    case "back-tcl":
      if (state.callers.length) visitPage(state.callers.at(-1));
      break;
    case "chart-node": selectChartNode(Number(index)); break;
    case "node-notes": openNodeNotes(button); break;
    case "chart-line": {
      const location = chartLocations().find(({step}) => step.offset === Number(offset));
      if (location) showLine(location.step.line, location.step.offset);
      break;
    }
    case "find-previous": stepSearch(button.dataset.searchKind, -1); break;
    case "find-next": stepSearch(button.dataset.searchKind, 1); break;
    case "code-line": selectSourceLine(Number(line)); break;
    case "open-child": {
      const step = selectedLocation()?.step;
      if (step?.openable) followSource(step.path, step.line);
      break;
    }
    case "makefile":
      visitPage({file: state.flow.file, view: "flow", stage: state.stage, entry: state.entry,
        callers: state.callers, line: state.flow.targets[state.stage]?.line});
      break;
    case "simulation":
    case "setting":
      if (setting) { state.simulateSearch = setting; state.limitSettings = true; state.tracePath = []; }
      state.panel = "simulation";
      state.openPanel = true;
      renderInspector();
      break;
    case "trace-setting": {
      const variable = state.data.settings.find(item => item.key === setting);
      if (variable) showTracePath([{name: variable.name, setting}]);
      break;
    }
    case "trace-reference": {
      const id = button.dataset.traceId;
      const definition = state.traceData?.definitions[id];
      if (definition) {
        showTracePath([...state.tracePath, {id, name: definition.name, setting: definition.setting}]);
      }
      break;
    }
    case "trace-back":
      showTracePath(state.tracePath.slice(0, Number(index) + 1));
      break;
    case "view-impact":
      impact.open(state.overrides, state.data.settings);
      break;
    case "all-notes": openNoteIndex(); break;
    case "inspect-tab":
      state.panel = "details";
      state.openPanel = true;
      renderInspector();
      break;
    case "details":
    case "close-details":
      state.openPanel = action === "details" && !state.openPanel;
      renderInspector();
      break;
    case "relation": selectRelation(Number(index)); break;
    case "close-asset": state.asset = null; renderDetails(); break;
    case "all-settings": state.limitSettings = false; renderSettings(); break;
    case "reset-settings":
      clearTimeout(simTimer);
      state.overrides = {};
      renderInspector();
      applySimulation();
      break;
    case "edges": state.allEdges = !state.allEdges; renderToolbar(); scheduleWires(); break;
    case "zoom-in":
    case "zoom-out":
    case "reset-zoom": {
      const zoom = state.zoom + (action === "zoom-in" ? .1 : -.1);
      state.zoom = action === "reset-zoom" ? 1 : Math.max(.6, Math.min(1.5, Math.round(zoom * 10) / 10));
      renderToolbar();
      graph.style.zoom = state.zoom;
      scheduleWires();
      break;
    }
  }
});

document.addEventListener("input", event => {
  const field = event.target;
  if (!state.data) return;
  if (field.id === "file-search") { state.fileSearch = field.value; renderFiles(); }
  else if (field.id === "settings-search") { state.simulateSearch = field.value; state.limitSettings = true; renderSettings(); }
  else if (field.dataset.searchInput) updateSearch(field.dataset.searchInput, field.value);
  else if (field.dataset.override && field.tagName === "INPUT") updateOverride(field, false);
});

document.addEventListener("change", event => {
  if (event.target.dataset.override) updateOverride(event.target, true);
});

document.addEventListener("keydown", event => {
  if (event.target.closest?.("dialog")) return;
  const kind = event.target.dataset?.searchInput;
  if (kind && !event.isComposing) {
    if (event.key === "Enter") {
      event.preventDefault();
      stepSearch(kind, event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "Escape" && event.target.value) {
      event.preventDefault();
      event.target.value = "";
      updateSearch(kind, "");
      return;
    }
  }
  if (event.key === "Escape" && state.openPanel && matchMedia("(max-width: 950px)").matches) {
    state.openPanel = false;
    renderInspector();
    $(".mobile-details").focus();
  }
});

new ResizeObserver(scheduleWires).observe(scrolling);

let pan = null;

scrolling.addEventListener("pointerdown", event => {
  if (event.button !== 0 || event.pointerType === "touch" ||
      event.target.closest("button, a, .preview-note")) return;
  const bounds = scrolling.getBoundingClientRect();
  if (event.clientX - bounds.left >= scrolling.clientWidth || event.clientY - bounds.top >= scrolling.clientHeight) return;
  event.preventDefault();
  pan = {pointer: event.pointerId, x: event.clientX, y: event.clientY,
    left: scrolling.scrollLeft, top: scrolling.scrollTop};
  scrolling.setPointerCapture(event.pointerId);
  scrolling.classList.add("panning");
});

function stopPanning(event) {
  if (pan?.pointer !== event.pointerId) return;
  pan = null;
  scrolling.classList.remove("panning");
}

window.addEventListener("pointermove", event => {
  if (pan?.pointer !== event.pointerId) return;
  if (!(event.buttons & 1)) { stopPanning(event); return; }
  scrolling.scrollTo(pan.left + pan.x - event.clientX, pan.top + pan.y - event.clientY);
});
window.addEventListener("pointerup", stopPanning);
window.addEventListener("pointercancel", stopPanning);

const workspace = $(".workspace");
const minimumGraphWidth = 350;
const resizablePanels = [
  {divider: $("#sidebar-divider"), element: $("#sidebar"), property: "--sidebar-width", direction: 1},
  {divider: $("#panel-divider"), element: side, property: "--inspector-width", direction: -1},
];
let drag = null;

function maximumPanelWidth(panel, minimum) {
  let reserved = minimumGraphWidth;
  for (const other of resizablePanels) {
    const dividerWidth = other.divider.offsetWidth;
    if (!dividerWidth) continue;
    reserved += dividerWidth;
    if (other !== panel) reserved += other.element.offsetWidth;
  }
  return Math.max(minimum, workspace.clientWidth - reserved);
}

function resizePanel(panel, width) {
  const minimum = Number(panel.divider.getAttribute("aria-valuemin"));
  const size = Math.round(Math.max(minimum, Math.min(maximumPanelWidth(panel, minimum), width)));
  if (panel.element.offsetWidth !== size) workspace.style.setProperty(panel.property, `${size}px`);
}

function updatePanelRanges() {
  for (const panel of resizablePanels) {
    if (!panel.divider.offsetWidth) continue;
    const minimum = Number(panel.divider.getAttribute("aria-valuemin"));
    panel.divider.setAttribute("aria-valuemax", maximumPanelWidth(panel, minimum));
    panel.divider.setAttribute("aria-valuenow", panel.element.offsetWidth);
  }
}

for (const panel of resizablePanels) {
  panel.divider.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    panel.divider.focus({preventScroll: true});
    drag = {panel, pointer: event.pointerId, start: event.clientX, width: panel.element.offsetWidth};
    panel.divider.setPointerCapture(event.pointerId);
    panel.divider.classList.add("dragging");
    workspace.classList.add("resizing");
  });
  panel.divider.addEventListener("lostpointercapture", stopResize);
  const offsets = {ArrowLeft: -24 * panel.direction, ArrowRight: 24 * panel.direction, Home: -Infinity, End: Infinity};
  panel.divider.addEventListener("keydown", event => {
    const offset = offsets[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    resizePanel(panel, panel.element.offsetWidth + offset);
    updatePanelRanges();
  });
}

function stopResize(event) {
  if (drag?.pointer !== event.pointerId) return;
  drag.panel.divider.classList.remove("dragging");
  drag = null;
  workspace.classList.remove("resizing");
}
window.addEventListener("pointermove", event => {
  if (drag?.pointer !== event.pointerId) return;
  if (!(event.buttons & 1)) { stopResize(event); return; }
  const {panel, width, start} = drag;
  resizePanel(panel, width + (event.clientX - start) * panel.direction);
  updatePanelRanges();
});
window.addEventListener("pointerup", stopResize);
window.addEventListener("pointercancel", stopResize);
new ResizeObserver(() => {
  for (const panel of resizablePanels) {
    if (panel.divider.offsetWidth) resizePanel(panel, panel.element.offsetWidth);
  }
  updatePanelRanges();
}).observe(workspace);

$("#graph-find").innerHTML = searchMarkup("graph", "搜尋流程節點");

try {
  state.data = await requestJson("/api/project");
  $("#project-name").textContent = state.data.project;
  state.flow = state.data.flows.find(flow => flow.id === "pnr") ?? state.data.flows[0];
  if (matchMedia("(max-width: 950px)").matches) state.zoom = .7;
  showStage(state.flow.targets.init_design?.script ? "init_design" : state.flow.main.find(name => state.flow.targets[name].script) ?? state.flow.main[0]);
  $('[data-action="reload-project"]').disabled = false;
} catch (error) {
  $("#view-title").textContent = "無法開啟專案";
  graph.innerHTML = `<p class="empty error">${escape(error.message)}</p>`;
}
