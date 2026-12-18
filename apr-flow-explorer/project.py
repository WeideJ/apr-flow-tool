from collections import defaultdict
from fnmatch import fnmatchcase
from functools import lru_cache
from pathlib import Path
import re

from makeflow import layout_targets, read_makefile
from tcl_syntax import (body_commands, commands, condition_result, expand, group_end, if_parts, list_words,
                        regexp_matches, switch_parts, text_value, tri_and, tri_not, tri_or, value_of,
                        variable_references)


FLOWS = (
    ("pnr", "P&R", "佈局與繞線", "icc2/Makefile", "icc2_pnr_setup.tcl"),
    ("dp-flat", "DP Flat", "平面設計規劃", "icc2/rm_setup/Makefile_dp_flat", "icc2_dp_setup.tcl"),
    ("dp-hier", "DP Hier", "階層式設計規劃", "icc2/rm_setup/Makefile_dp_hier", "icc2_dp_setup.tcl"),
)
FILE_EXT = re.compile(r"\.(?:tcl|sdc|v|sv|vhdl|vhd|v.gz|def|scandef|ndm|tf|tluplus|map|lef|db|upf|saif|spef|txt|gds|oas)(?:\.gz)?$", re.I)
FILE_COMMANDS = {
    "read_verilog", "read_sdc", "read_def", "read_parasitic_tech", "read_saif", "read_spef",
    "read_upf", "load_upf", "read_lef", "read_ocvm", "read_db", "read_scan_def",
    "write_verilog", "write_sdc", "write_def", "write_gds", "write_oasis", "write_sdf",
}
NON_FILE_OPTIONS = {"-top", "-corner", "-corners", "-mode", "-modes", "-scenario", "-scenarios", "-name",
                    "-format", "-version", "-scope", "-design", "-include", "-exclude", "-add_def_only_objects"}
LOOPS = {"for", "while", "foreach", "foreach_in_collection"}
DETAILS = {"set", "puts", "echo", "lappend", "append", "unset", "incr", "proc",
           "reset_app_options", "print_message_info"}
TERMINALS = {"return", "exit", "error", "break", "continue"}


def status(value):
    return "active" if value is True else "inactive" if value is False else "runtime"


def switch_match(mode, pattern, value, nocase):
    if pattern is None or value is None:
        return None
    pattern, value = text_value(pattern), text_value(value)
    if mode == "-regexp":
        return regexp_matches(pattern, value, nocase)
    if nocase:
        pattern, value = pattern.lower(), value.lower()
    if mode == "-glob":
        return None if re.search(r"[\\\[\]]", pattern) else fnmatchcase(value, pattern)
    return value == pattern


def option_word(word):
    if word.kind == "{":
        return "{" + word.text + "}"
    if word.kind == '"':
        return '"' + word.text + '"'
    return word.text


def app_option_summary(args):
    values = {}
    words = iter(args)
    for word in words:
        if word.kind == "" and word.text in {"-name", "-value", "-list", "-block"}:
            values[word.text] = next(words, None)
    if values.get("-name") and values.get("-value"):
        name, value = (option_word(values[key]) for key in ("-name", "-value"))
        return {"flag": "-name", "rows": [f"{name} = {value}"]}
    items = values.get("-list")
    if items is None:
        return None

    text = items.text
    elements = None
    if items.kind == "{":
        elements = list_words(re.sub(r"\\\n[ \t]*", " ", text))
    elif items.kind == "" and text.startswith("[") and text.endswith("]") and group_end(text, 0) == len(text):
        call = list(commands(text[1:-1]))
        if len(call) == 1 and call[0][0].text == "list":
            elements = [option_word(word) for word in call[0][1:]]
    elif items.kind == '"' and not re.search(r"[$\[\\]", text):
        elements = list_words(text)
    if elements and len(elements) % 2 == 0:
        rows = [f"{name} = {value}" for name, value in zip(elements[::2], elements[1::2])]
    else:
        rows = [option_word(items)]
    return {"flag": "-list", "rows": rows}


def file_arguments(args):
    words = iter(args)
    for word in words:
        if word.kind == "" and word.text in NON_FILE_OPTIONS:
            next(words, None)
        elif not (word.kind == "" and word.text.startswith("-")):
            yield word


class Project:
    def __init__(self, root):
        self.root = root.resolve()
        self.cwd = self.root / "icc2"
        if not self.cwd.is_dir():
            raise ValueError(f"找不到 ICC2 專案目錄：{self.cwd}")
        self.sources = sorted(p.relative_to(self.root).as_posix() for p in self.root.rglob("*.tcl")
                              if p.is_file() and self.relative(p))
        self.config_files = {p for p in self.sources if p.startswith("icc2/rm_setup/")}
        self.flows = {}
        for key, name, description, path, config in FLOWS:
            if not (self.root / path).is_file():
                continue
            targets = read_makefile(self.read(path))
            for target in targets.values():
                if target["script"]:
                    target["script"] = self.relative(self.cwd / target["script"])
            main, optional = layout_targets(targets)
            self.flows[key] = dict(id=key, name=name, description=description, file=path, config=config,
                                   targets=targets, main=main, optional=optional)
        if not self.flows:
            raise ValueError("找不到 ICC2 RM 的 Makefile。")
        self.readable = set(self.sources) | {flow["file"] for flow in self.flows.values()}
        self.settings = self.find_settings()

    def relative(self, file):
        try:
            return file.resolve().relative_to(self.root).as_posix()
        except (ValueError, OSError):
            return None

    @lru_cache(maxsize=192)
    def read(self, path):
        relative = self.relative(self.root / path)
        if relative != path:
            raise ValueError("無法讀取此路徑。")
        return (self.root / relative).read_text(encoding="utf-8", errors="replace")

    @lru_cache(maxsize=192)
    def parsed(self, path):
        return tuple(commands(self.read(path)))

    def find_settings(self):
        choices = defaultdict(list)
        rule = r'\$(?:\{([A-Z][A-Z0-9_]+)\}|([A-Z][A-Z0-9_]+))\s*(?:==|\beq\b)\s*"([A-Za-z0-9_]+)"'
        for file in self.sources:
            for one, two, choice in re.findall(rule, self.read(file)):
                values = choices[one or two]
                if choice not in values:
                    values.append(choice)
        result = {}
        for path in sorted(self.config_files):
            lines = self.read(path).splitlines()
            for words in self.parsed(path):
                if len(words) != 3 or words[0].text != "set" or not re.fullmatch(r"[A-Z][A-Z0-9_]*", words[1].text):
                    continue
                name = words[1].text
                key = f"{path}:{name}"
                comment = lines[words[0].line - 1].partition(";#")[2].strip()
                result[key] = dict(key=key, name=name, file=path, line=words[0].line,
                                   default=words[2].text, choices=choices[name], comment=comment)
        return result

    def overview(self):
        return dict(project=self.root.name, flows=list(self.flows.values()), files=self.sources,
                    settings=list(self.settings.values()))

    def validate_overrides(self, overrides):
        if not isinstance(overrides, dict) or any(key not in self.settings or not isinstance(value, str) or len(value) > 1000
                                                  for key, value in overrides.items()):
            raise ValueError("模擬值僅接受 rm_setup 設定檔中的變數。")

    def trace_settings(self, flow_id, overrides):
        if flow_id not in self.flows:
            raise ValueError("找不到指定的流程。")
        self.validate_overrides(overrides)
        analysis = Analysis(self, overrides, None)
        env = TraceVariables()
        analysis.scan("icc2/rm_setup/" + self.flows[flow_id]["config"], env, True)
        return {"definitions": analysis.definitions, "settings": analysis.setting_definitions}

    def inspect(self, flow_id, entry, selected, overrides):
        if flow_id not in self.flows or selected not in self.readable or (entry and entry not in self.sources):
            raise ValueError("找不到指定的流程或檔案。")
        self.validate_overrides(overrides)
        analysis = Analysis(self, overrides, selected)
        env = {}
        config = "icc2/rm_setup/" + self.flows[flow_id]["config"]
        if entry:
            analysis.scan(entry, env, True)
        context = "active"
        if selected in self.sources and selected not in analysis.scanned:
            # A Tcl opened directly from the file list uses the selected flow's setup.
            if entry and any(link["path"] == selected and link["state"] == "inactive"
                             for values in analysis.links.values() for link in values.values()):
                context = "preview"
                env = {}
            if (not entry or context == "preview") and config != selected and config in self.config_files:
                analysis.scan(config, env, True)
            analysis.scan(selected, env, True)
        outgoing = analysis.links[selected].values()
        incoming = [item for values in analysis.links.values() for item in values.values()
                    if item["path"] == selected and item["file"] != selected]
        return dict(path=selected, content=self.read(selected), context=context, steps=analysis.steps,
                    links=sorted(outgoing, key=lambda item: item["line"]), incoming=incoming)


class TraceVariables(dict):
    def __init__(self, values=(), origins=()):
        super().__init__(values)
        self.origins = dict(origins)

    def __setitem__(self, name, value):
        super().__setitem__(name, value)
        self.origins.pop(name, None)

    def copy(self):
        return TraceVariables(self, self.origins)


class Analysis:
    def __init__(self, project, overrides, selected, observer=None):
        self.project = project
        self.overrides = overrides
        self.selected = selected
        self.observer = observer
        self.steps = []
        self.links = defaultdict(dict)
        self.scanned = set()
        self.stack = set()
        self.definitions = {}
        self.setting_definitions = {}
        self.assignment_counts = defaultdict(int)

    def trace_assignment(self, command, word, variable, filename, value, env, state):
        key = f"{filename}:{variable}"
        setting = self.project.settings.get(key)
        editable = setting and setting["line"] == command.line
        # Keep each observed assignment separate so references retain the value at the point of use.
        anchor = (filename, command.offset, variable)
        self.assignment_counts[anchor] += 1
        identifier = f"{filename}:{command.offset}:{variable}:{self.assignment_counts[anchor]}"
        references = []
        for literal, name in dict.fromkeys(variable_references(word)):
            resolved_name = expand(name, env, self.builtin, filename) if "$" in name else name
            origin = env.origins.get(resolved_name) if isinstance(resolved_name, str) else None
            references.append(dict(label=literal, definition=origin))
        self.definitions[identifier] = dict(name=variable, file=filename, line=command.line,
                                            expression=option_word(word), value=text_value(value) if value is not None else None,
                                            overridden=key in self.overrides, setting=key if editable else None,
                                            state=status(state), references=references)
        if editable and (state is True or key not in self.setting_definitions):
            self.setting_definitions[key] = identifier
        return identifier

    def resolve(self, value, env, current):
        if value is None or not isinstance(value, str) or not value.strip():
            return None, "dynamic" if value is None else "empty"
        if any(char in value for char in "*?\0"):
            return None, "dynamic"
        path = Path(value)
        root, cwd = self.project.root, self.project.cwd
        search = env.get("search_path", ())
        search = search if isinstance(search, tuple) else tuple(search.split()) if isinstance(search, str) else ()
        # The recipes run from the ICC2 directory. Bare source names may use the ICC2 search path.
        candidates = [cwd / path]
        if not path.is_absolute() and not value.startswith(("./", "../", ".\\", "..\\")):
            candidates += [cwd / text_value(folder) / path for folder in search]
            candidates += [(root / current).parent / path]
        for candidate in candidates:
            relative = self.project.relative(candidate)
            if relative and (root / relative).exists():
                return relative, "found"
        expected = self.project.relative(candidates[0])
        return expected, "missing" if expected else "external"

    def builtin(self, script, env, filename):
        calls = commands(script)
        words = next(calls, [])
        if not words:
            return ""
        if next(calls, None) is not None:
            return None
        name, *arguments = words
        args = [value_of(word, env, self.builtin, filename) for word in arguments]
        if name.text == "info" and len(args) == 2 and args[0] == "exists":
            return args[1] in env if args[1] is not None else None
        if any(arg is None for arg in args):
            return None
        if name.text == "list":
            return tuple(args)
        if name.text == "concat":
            return tuple(item for arg in args for item in (arg if isinstance(arg, tuple) else str(arg).split()))
        if name.text == "regexp":
            nocase = False
            if args and args[0] == "-nocase":
                nocase = True
                args = args[1:]
            if args and args[0] == "--":
                args = args[1:]
            elif args and text_value(args[0]).startswith("-"):
                return None
            if len(args) == 2:
                return regexp_matches(*(text_value(arg) for arg in args), nocase=nocase)
        if name.text == "pwd" and not args:
            return self.project.cwd.as_posix()
        if name.text == "which" and len(args) == 1:
            if not args[0]:
                return ""
            path, result = self.resolve(args[0], env, filename)
            if result == "found":
                return (self.project.root / path).as_posix()
            return "" if result == "missing" else None
        if name.text == "file" and len(args) >= 2:
            if args[0] == "exists":
                if not args[1]:
                    return False
                _, result = self.resolve(args[1], env, filename)
                return result == "found" if result in {"found", "missing"} else None
            if args[0] == "join":
                return Path(*(text_value(arg) for arg in args[1:])).as_posix()
            if args[0] == "dirname":
                return Path(text_value(args[1])).parent.as_posix()
        return None

    def record(self, filename, word, value, env, state, guards, kind, command):
        path, availability = self.resolve(value, env, filename)
        if self.observer and state is not False:
            self.observer.file(filename, command, word, kind, path, value, availability, state)
        link = dict(file=filename, line=command.line, expression=word.text, path=path, kind=kind,
                    command=command.text, availability=availability, state=status(state), conditions=guards)
        key = (command.line, word.text, path, kind)
        previous = self.links[filename].get(key)
        if previous is None or state is True or (state is None and previous["state"] == "inactive"):
            self.links[filename][key] = link
        return path, availability

    def scan(self, filename, env, state, guards=()):
        if filename in self.stack or filename not in self.project.readable:
            return
        self.scanned.add(filename)
        self.stack.add(filename)
        try:
            steps = [] if filename == self.selected else None
            self.walk(self.project.parsed(filename), env, filename, state, guards, steps)
            if steps is not None and (not self.steps or state is True):
                self.steps = steps
        finally:
            self.stack.remove(filename)

    def walk(self, lines, env, filename, state, guards, steps=None):
        reachable = True
        for words in lines:
            command, *args = words
            name = command.text
            current = tri_and(state, reachable)
            if self.observer and current is not False and name not in {"puts", "echo", "source", "if"}:
                self.observer.arguments(filename, command, args, env, current)
            step = None
            if steps is not None:
                kind = "detail" if name in DETAILS else "terminal" if name in TERMINALS else "command"
                step = dict(kind=kind, command=name, line=command.line, endLine=words[-1].end_line,
                            offset=command.offset, state=status(current))
                if name == "set_app_options" and (summary := app_option_summary(args)):
                    step["appOptions"] = summary
                steps.append(step)
            if name == "if":
                branches = ((keyword, condition.text if condition else None,
                             condition_result(condition.text, env, self.builtin, filename) if condition else None, body)
                            for keyword, condition, body in if_parts(words))
                falls_through = self.walk_branches(branches, env, filename, current, guards, step)
                reachable = tri_and(reachable, falls_through)
            elif name == "switch" and (parts := switch_parts(args)):
                branches = self.switch_branches(command, parts, env, filename)
                falls_through = self.walk_branches(branches, env, filename, current, guards, step)
                reachable = tri_and(reachable, falls_through)
            elif name == "set" and len(args) == 2 and current is not False:
                variable = value_of(args[0], env, self.builtin, filename)
                if not isinstance(variable, str):
                    continue
                value = value_of(args[1], env, self.builtin, filename)
                value = self.overrides.get(f"{filename}:{variable}", value)
                origin = None
                if isinstance(env, TraceVariables) and filename in self.project.config_files:
                    origin = self.trace_assignment(command, args[1], variable, filename, value, env, current)
                env[variable] = value
                if origin is not None:
                    env.origins[variable] = origin
                if filename in self.project.config_files:
                    items = value if isinstance(value, tuple) else (value,)
                    for item in items:
                        if isinstance(item, str) and FILE_EXT.search(item) and not item.startswith("[list "):
                            self.record(filename, args[1], item, env, current, guards, "設定路徑", command)
            elif name == "lappend" and len(args) >= 2 and current is not False:
                var = args[0].text
                previous = env.get(var, ())
                if isinstance(previous, tuple):
                    env[var] = previous + tuple(value for word in args[1:]
                                                if (value := value_of(word, env, self.builtin, filename)) is not None)
            elif name == "source" and args:
                word = args[-1]
                value = value_of(word, env, self.builtin, filename)
                path, available = self.record(filename, word, value, env, current, guards, "載入 Tcl", command)
                if step is not None:
                    step.update(kind="source", expression=word.text, path=path, availability=available,
                                openable=available == "found" and path in self.project.sources)
                if available == "found" and path in self.project.sources and current is not False:
                    self.scan(path, env if current is True else env.copy(), current, guards)
            elif name in FILE_COMMANDS:
                for word in file_arguments(args):
                    value = value_of(word, env, self.builtin, filename)
                    items = value if isinstance(value, tuple) else (value,)
                    for item in items:
                        if isinstance(item, str) and FILE_EXT.search(item):
                            kind = "輸出檔案" if name.startswith("write_") else "讀取資料"
                            self.record(filename, word, item, env, current, guards, kind, command)
                        elif item is None and word.text.startswith("$") and current is not False:
                            self.record(filename, word, item, env, current, guards, "檔案參數", command)
            elif name in LOOPS and len(args) >= 2 and args[-1].kind == "{":
                self.walk_loop(command, args, env, filename, current, guards, step)
            elif name in {"catch", "redirect"} and args and args[-1].kind == "{":
                body = args[-1]
                children = [] if step is not None else None
                self.walk(body_commands(body), env.copy(), filename, tri_and(current, None),
                          guards + (name,), children)
                if step is not None:
                    step.update(kind="block", body=children, endLine=body.line, scopeEnd=body.end_line)
            elif name in TERMINALS:
                reachable = False
        return reachable

    def walk_loop(self, command, args, env, filename, state, guards, step):
        name = command.text
        if name == "foreach":
            values = [value_of(word, env, self.builtin, filename) for word in args[1:-1:2]]
            enters = True if any(values) else None if None in values else False
        elif name == "while" and args[0].kind == "{":
            enters = condition_result(args[0].text, env, self.builtin, filename)
        else:
            enters = None
        if self.observer and state is not False:
            self.observer.branch(filename, command, command.text, enters, state, loop=True)
        body = args[-1]
        body_env = env.copy()
        if name.startswith("foreach"):
            for word in args[:-1:2]:
                for variable in word.text.split():
                    body_env[variable] = None
        children = [] if step is not None else None
        self.walk(body_commands(body), body_env, filename, tri_and(state, enters),
                  guards + (name,), children)
        if state is not False and enters is not False:
            for variable, value in body_env.items():
                if variable not in env or env[variable] != value:
                    env[variable] = None
        if step is not None:
            test = args[1].text if name == "for" else " ".join(word.text for word in args[:-1])
            step.update(kind="loop", test=test, body=children, yes=status(tri_and(state, enters)),
                        no=status(tri_and(state, True if enters is False else None)),
                        endLine=body.line, scopeEnd=body.end_line)

    def switch_branches(self, command, parts, env, filename):
        selector, arms, mode, nocase, literal = parts
        value = value_of(selector, env, self.builtin, filename)
        patterns = []
        matched = False
        keyword = command
        for index, (pattern, body) in enumerate(arms):
            if not patterns and index:
                keyword = pattern
            patterns.append(option_word(pattern))
            if literal:
                key = None if pattern.kind != "{" and "\\" in pattern.text else pattern.text
            else:
                key = value_of(pattern, env, self.builtin, filename)
            if key == "default" and index == len(arms) - 1:
                yield keyword, None, None, body
                break
            result = switch_match(mode, key, value, nocase)
            matched = tri_or(matched, result)
            if body.text != "-":
                test = f'{option_word(selector)} matches {" | ".join(patterns)}'
                yield keyword, test, matched, body
                patterns = []
                matched = False

    def walk_branches(self, cases, env, filename, state, guards, step):
        remaining = True
        branches = []
        outcomes = []
        labels = guards
        if step is not None:
            step.update(kind=step["command"], branches=[])
        for keyword, condition, outcome, body in cases:
            reached = tri_and(state, remaining)
            if condition is not None:
                if self.observer and reached is not False:
                    self.observer.branch(filename, keyword, condition, outcome, reached)
                labels = guards + (condition,)
                possible = tri_and(remaining, outcome)
                remaining = tri_and(remaining, tri_not(outcome))
            else:
                possible, remaining = remaining, False
                labels = labels + ("else",)
            branch_env = env.copy()
            children = [] if step is not None else None
            falls_through = self.walk(body_commands(body), branch_env, filename,
                                      tri_and(state, possible), labels, children)
            if possible is not False:
                outcomes.append((possible, falls_through))
                if falls_through is not False:
                    branches.append(branch_env)
            if step is not None:
                step["branches"].append(dict(test=condition, offset=keyword.offset,
                                             line=keyword.line, endLine=body.line, scopeEnd=body.end_line,
                                             state=status(reached),
                                             yes=status(tri_and(state, possible)), no=status(tri_and(state, remaining)),
                                             body=children))
        if remaining is not False:
            outcomes.append((remaining, True))
        if state is False or not branches:
            if state is not False:
                return tri_and(remaining, True)
        else:
            if remaining is not False:
                branches.append(env.copy())
            for name in set().union(*(branch.keys() for branch in branches)):
                values = [branch.get(name) for branch in branches]
                env[name] = values[0] if all(value == values[0] for value in values) else None
                if isinstance(env, TraceVariables):
                    origins = [branch.origins.get(name) for branch in branches]
                    if origins[0] is not None and all(origin == origins[0] for origin in origins):
                        env.origins[name] = origins[0]
        if all(outcome is True for _, outcome in outcomes):
            return True
        result = False
        for possible, outcome in outcomes:
            result = tri_or(result, tri_and(possible, outcome))
        return result
