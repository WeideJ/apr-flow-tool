from collections import defaultdict
from functools import lru_cache

from project import Analysis
from tcl_syntax import VARIABLE, text_value, variable_references


class Observations:
    def __init__(self):
        self.items = defaultdict(set)

    def add(self, kind, file, command, label, text, state):
        if state is None:
            text = f"{text}（可能）"
        self.items[kind, file, command.line, command.offset, label].add(text)

    def arguments(self, file, command, args, env, state):
        for word in args:
            for literal, name in variable_references(word):
                if name in env:
                    value = env[name]
                    text = (text_value(value) or "（空值）") if value is not None else "無法靜態解析"
                    self.add("argument", file, command, f"{command.text} · {literal}", text, state)

    def branch(self, file, command, test, outcome, state, loop=False):
        yes, no = ("進入迴圈", "跳過迴圈") if loop else ("條件成立", "條件不成立")
        text = yes if outcome is True else no if outcome is False else "執行時決定"
        self.add("branch", file, command, test, text, state)

    def file(self, file, command, word, kind, path, value, availability, state):
        if kind == "設定路徑":
            return
        text = path or (value if isinstance(value, str) else "") or "無法解析路徑"
        if availability == "missing" and kind == "載入 Tcl":
            text += "（檔案未找到）"
        self.add("file", file, command, f"{kind} · {word.text}", text, state)


def snapshot(project, overrides):
    result = {}
    scripts = {}
    for flow in project.flows.values():
        flow_id = flow["id"]
        data = project.trace_settings(flow_id, overrides)
        settings = {}
        for key, identifier in data["settings"].items():
            definition = data["definitions"][identifier]
            value = definition["value"]
            item = project.settings[key]
            settings["setting", item["file"], item["line"], 0, item["name"]] = {
                "無法靜態解析" if value is None else value or "（空值）"
            }
        result[flow_id, None] = settings
        for target in flow["targets"].values():
            script = target["script"]
            if script not in project.readable:
                continue
            if script not in scripts:
                observer = Observations()
                Analysis(project, overrides, None, observer).scan(script, {}, True)
                scripts[script] = observer.items
            result[flow_id, target["name"]] = scripts[script]
    return result


@lru_cache(maxsize=3)
def baseline(project):
    return snapshot(project, {})


@lru_cache(maxsize=4)
def simulated(project, items):
    return snapshot(project, dict(items))


def scenario(project, overrides):
    return simulated(project, tuple(sorted(overrides.items()))) if overrides else baseline(project)


@lru_cache(maxsize=3)
def reference_index(project):
    index = defaultdict(set)
    for file in project.sources:
        for number, line in enumerate(project.read(file).splitlines(), 1):
            code = line.partition(";#")[0]
            if code.lstrip().startswith("#"):
                continue
            for match in VARIABLE.finditer(code):
                # This list is a project-wide text index, independent of which scripts are loaded.
                prefix = code[:match.start()]
                if (len(prefix) - len(prefix.rstrip("\\"))) % 2:
                    continue
                index[match[1] or match[2]].add((file, number))
    return index


def compare(project, overrides, mode="all", setting=None):
    project.validate_overrides(overrides)
    if mode not in ("all", "single", "marginal"):
        raise ValueError("找不到指定的比較方式。")
    before_overrides = {}
    after_overrides = overrides
    if mode != "all":
        if not isinstance(setting, str) or setting not in overrides:
            raise ValueError("請選擇本次已修改的變數。")
        if mode == "single":
            after_overrides = {setting: overrides[setting]}
        else:
            before_overrides = {key: value for key, value in overrides.items() if key != setting}
    if not after_overrides:
        return dict(changes=[], references=[], entries=0, scripts=len(project.sources))
    old, new = scenario(project, before_overrides), scenario(project, after_overrides)
    changed_names = {project.settings[key]["name"] for key in after_overrides.keys() - before_overrides.keys()}
    grouped = defaultdict(list)
    confirmed = set()
    for scope, before in old.items():
        after = new[scope]
        for key in before.keys() | after.keys():
            kind, file, line, _, label = key
            previous, current = before.get(key), after.get(key)
            if previous == current or (kind in {"argument", "branch"} and (previous is None or current is None)):
                continue
            grouped[key, tuple(sorted(previous or ())), tuple(sorted(current or ()))].append(scope)
            confirmed.add((file, line))
            if kind == "setting":
                changed_names.add(label)
    changes = []
    for ((kind, file, line, offset, label), previous, current), scopes in sorted(grouped.items()):
        contexts = [dict(flow=flow_id, stage=stage,
                         label=f'{project.flows[flow_id]["name"]} · {stage}' if stage else
                         f'{project.flows[flow_id]["name"]} 設定') for flow_id, stage in scopes]
        changes.append(dict(kind=kind, file=file, line=line, label=label, offset=offset if kind != "setting" else None,
                            before=previous, after=current, scopes=[item["label"] for item in contexts],
                            contexts=contexts))
    references = defaultdict(set)
    index = reference_index(project)
    for name in changed_names:
        for file, line in index.get(name, ()):
            if (file, line) not in confirmed:
                references[file, line].add(name)
    return dict(changes=changes, references=[dict(file=file, line=line, variables=sorted(names))
                for (file, line), names in sorted(references.items())],
                entries=len(old) - len(project.flows), scripts=len(project.sources))
