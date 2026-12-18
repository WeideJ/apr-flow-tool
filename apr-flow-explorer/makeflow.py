import re


def substitute(value, variables):
    return re.sub(r"\$\((\w+)\)|\$\{(\w+)\}",
                  lambda match: variables.get(match[1] or match[2], match[0]), value)


def read_makefile(source):
    variables, targets, conditions = {}, {}, []
    target_names = []
    for number, line in enumerate(source.replace("\\\n", " ").splitlines(), 1):
        if line.startswith("\t"):
            if all(conditions):
                recipe = substitute(line.strip(), variables)
                script = re.search(r"(?:\s-f\s+|\bsource\s+)[\"']?([^\s\"'|;]+\.tcl)\b", recipe)
                for name in target_names:
                    target = targets[name]
                    target["recipe"].append(recipe)
                    if script:
                        target["script"] = script[1]
            continue
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        target_names = []
        comparison = re.fullmatch(r"(ifeq|ifneq)\s*\((.*?),(.*)\)", line)
        if comparison:
            equal = substitute(comparison[2], variables).strip() == substitute(comparison[3], variables).strip()
            conditions.append(equal if comparison[1] == "ifeq" else not equal)
        elif line == "else" and conditions:
            conditions[-1] = not conditions[-1]
        elif line == "endif" and conditions:
            conditions.pop()
        elif all(conditions):
            assignment = re.fullmatch(r"(\w+)\s*([:+?]?=)\s*(.*)", line)
            rule = re.fullmatch(r"([^:=]+):\s*(.*)", line)
            if assignment:
                name, operator, value = assignment.groups()
                if operator == "+=":
                    variables[name] = f"{variables.get(name, '')} {value}".strip()
                elif operator != "?=" or name not in variables:
                    variables[name] = substitute(value, variables) if operator == ":=" else value
            elif rule:
                for name in rule[1].split():
                    if name.startswith(".") or "%" in name:
                        continue
                    deps = substitute(rule[2], variables).replace("|", " ").split()
                    target = targets.setdefault(name, dict(name=name, deps=[], line=number, script=None, recipe=[]))
                    target["deps"] = list(dict.fromkeys(target["deps"] + deps))
                    target_names.append(name)
    return targets


def layout_targets(targets):
    main, visited = [], set()

    def visit(name):
        if name in visited or name not in targets:
            return
        visited.add(name)
        for dep in targets[name]["deps"]:
            visit(dep)
        main.append(name)

    goal = "all" if "all" in targets else next((x for x in targets if targets[x]["script"]), None)
    visit(goal)
    optional = [key for key, target in targets.items() if target["script"] and key not in visited]
    return main, optional
