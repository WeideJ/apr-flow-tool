from bisect import bisect_right
from dataclasses import dataclass
import operator
import re


@dataclass(frozen=True)
class Word:
    text: str
    kind: str
    line: int
    end_line: int = 0
    offset: int = 0


def group_end(text, start):
    """Return the index after a brace, quote, or command-substitution group."""
    opening = text[start]
    closing = {"{": "}", "[": "]", '"': '"'}[opening]
    depth = 1
    index = start + 1
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if opening == "{" and char == "{":
            depth += 1
        elif char == closing:
            depth -= 1
            if not depth:
                return index + 1
        elif opening == "[" and char in '{["' or opening == '"' and char == "[":
            index = group_end(text, index)
            continue
        index += 1
    return len(text)


def commands(text, first_line=1, first_offset=0):
    breaks = [match.start() for match in re.finditer("\n", text)]
    words = []
    index = 0
    while index < len(text):
        char = text[index]
        if text.startswith("\\\n", index):
            index += 2
        elif char in "\n;":
            if words:
                yield words
                words = []
            index += 1
        elif char.isspace():
            index += 1
        elif char == "#" and not words:
            while index < len(text):
                if text[index] == "\n" and text[index - 1] != "\\":
                    break
                index += 1
        else:
            start = index
            line = first_line + bisect_right(breaks, start)
            if char in '{"':
                index = group_end(text, index)
                end_line = first_line + bisect_right(breaks, index - 1)
                words.append(Word(text[start + 1:index - 1], char, line, end_line, first_offset + start))
                continue
            while index < len(text) and not (text[index].isspace() or text[index] == ";"):
                if text.startswith("\\\n", index):
                    break
                if text[index] == "\\":
                    index += 2
                elif text[index] == "[" or (text[index] == "{" and text[index - 1] == "$"):
                    index = group_end(text, index)
                else:
                    index += 1
            end_line = first_line + bisect_right(breaks, index - 1)
            words.append(Word(text[start:index], "", line, end_line, first_offset + start))
    if words:
        yield words


def body_commands(word):
    return commands(word.text, word.line, word.offset + bool(word.kind))


LIST_QUOTED = re.compile(r'"(?:\\.|[^"\\])*"', re.DOTALL)
LIST_BARE = re.compile(r'(?:\\.|[^\\\s])+', re.DOTALL)


def list_spans(text):
    result = []
    index = 0
    while index < len(text):
        if text[index].isspace():
            index += 1
            continue
        start = index
        if text[index] == "{":
            index = group_end(text, index)
            if text[index - 1] != "}":
                return None
        else:
            pattern = LIST_QUOTED if text[index] == '"' else LIST_BARE
            match = pattern.match(text, index)
            if not match:
                return None
            index = match.end()
        if index < len(text) and not text[index].isspace():
            return None
        result.append((start, index))
    return result


def list_words(text):
    """Split a Tcl list literal while retaining each element's spelling."""
    spans = list_spans(text)
    return None if spans is None else [text[start:end] for start, end in spans]


VARIABLE = re.compile(r"\$\{([^}]+)\}|\$([\w:]+(?:\([^()]*\))?)")


def variable_references(word):
    if word.kind != "{":
        yield from references_in(word.text)


def references_in(text):
    index = 0
    while index < len(text):
        if text[index] == "\\":
            index += 2
            continue
        if text[index] == "[":
            end = group_end(text, index)
            for call in commands(text[index + 1:end - 1]):
                for word in call:
                    yield from variable_references(word)
            index = end
            continue
        if text[index] == "$" and (match := VARIABLE.match(text, index)):
            name = match[1] or match[2]
            yield match[0], name
            if "$" in name:
                yield from references_in(name)
            index = match.end()
            continue
        index += 1


def text_value(value):
    if isinstance(value, tuple):
        return " ".join(text_value(item) for item in value)
    if isinstance(value, bool):
        return "1" if value else "0"
    return str(value)


def expand(text, variables, builtin, filename):
    parts = []
    index = 0
    while index < len(text):
        char = text[index]
        if char == "\\" and index + 1 < len(text):
            escaped = text[index + 1]
            parts.append({"n": "\n", "t": "\t", "\n": " "}.get(escaped, escaped))
            index += 2
            continue
        if char == "$":
            match = VARIABLE.match(text, index)
            if match:
                name = match[1] or match[2]
                if "$" in name:
                    name = expand(name, variables, builtin, filename)
                value = variables.get(name)
                if value is None:
                    return None
                if not parts and match.end() == len(text):
                    return value
                parts.append(text_value(value))
                index = match.end()
                continue
        if char == "[":
            end = group_end(text, index)
            value = builtin(text[index + 1:end - 1], variables, filename)
            if value is None:
                return None
            if not parts and end == len(text):
                return value
            parts.append(text_value(value))
            index = end
            continue
        parts.append(char)
        index += 1
    return "".join(parts)


def value_of(word, variables, builtin, filename):
    if word.kind == "{":
        return re.sub(r"\\\n[ \t]*", " ", word.text)
    return expand(word.text, variables, builtin, filename)


def tri_and(one, two):
    if one is False or two is False:
        return False
    return True if one is True and two is True else None


def tri_or(one, two):
    if one is True or two is True:
        return True
    return False if one is False and two is False else None


def tri_not(value):
    return None if value is None else not value


NUMBER = re.compile(r"[+-]?(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)")
BOOLEAN_WORDS = {"true": True, "yes": True, "on": True, "false": False, "no": False, "off": False}


def number_value(text):
    if not NUMBER.fullmatch(text):
        return None
    digits = text.lower().lstrip("+-")
    try:
        if digits.startswith(("0x", "0b", "0o")):
            return int(text, 0)
        if "." in digits or "e" in digits:
            return float(text)
        return int(text, 8 if digits.startswith("0") else 10)
    except ValueError:
        return None


def truth(value):
    if isinstance(value, bool):
        return value
    if value is None:
        return None
    text = text_value(value).strip().lower()
    if text in BOOLEAN_WORDS:
        return BOOLEAN_WORDS[text]
    number = number_value(text)
    return None if number is None else bool(number)


COMPARISONS = {"==": operator.eq, "!=": operator.ne, "eq": operator.eq, "ne": operator.ne,
               "<": operator.lt, "<=": operator.le, ">": operator.gt, ">=": operator.ge}
PRECEDENCE = {"||": 1, "&&": 2, "==": 3, "!=": 3, "eq": 3, "ne": 3,
              "<": 4, "<=": 4, ">": 4, ">=": 4}
EXPRESSION_OPERATOR = re.compile(r"&&|\|\||==|!=|<=|>=|[()!<>]|(?:eq|ne)\b")
BARE_WORD = re.compile(r"[a-zA-Z_]\w*")


def expression_tokens(text):
    index = 0
    while index < len(text):
        char = text[index]
        if char.isspace():
            index += 1
        elif text.startswith("\\\n", index):
            index += 2
        elif char in '{"[':
            end = group_end(text, index)
            if end <= index + 1 or text[end - 1] != {"{": "}", '"': '"', "[": "]"}[char]:
                raise ValueError("Unclosed expression operand")
            yield Word(text[index:end], "", 1) if char == "[" else Word(text[index + 1:end - 1], char, 1)
            index = end
        elif match := EXPRESSION_OPERATOR.match(text, index):
            yield match[0]
            index = match.end()
        elif match := (VARIABLE.match(text, index) or NUMBER.match(text, index) or BARE_WORD.match(text, index)):
            literal = match[0]
            if match.re == BARE_WORD and literal.lower() not in BOOLEAN_WORDS:
                raise ValueError("Unsupported expression operand")
            yield Word(literal, "", 1)
            index = match.end()
        else:
            raise ValueError("Unsupported expression token")


def compare_values(symbol, left, right):
    if left is None or right is None:
        return None
    left, right = text_value(left), text_value(right)
    if symbol not in {"eq", "ne"}:
        a, b = number_value(left.strip()), number_value(right.strip())
        if a is not None and b is not None:
            return COMPARISONS[symbol](a, b)
    return COMPARISONS[symbol](left, right)


def condition_result(text, variables, builtin, filename):
    tokens = iter(expression_tokens(text))
    current = None

    def advance():
        nonlocal current
        previous, current = current, next(tokens, None)
        return previous

    def read(minimum=1):
        token = advance()
        if token == "!":
            value = tri_not(truth(read(5)))
        elif token == "(":
            value = read()
            if advance() != ")":
                raise ValueError("Unclosed expression parentheses")
        elif isinstance(token, Word):
            value = value_of(token, variables, builtin, filename)
        else:
            raise ValueError("Missing expression operand")
        while (precedence := PRECEDENCE.get(current, 0)) >= minimum:
            symbol = advance()
            right = read(precedence + 1)
            if symbol == "&&":
                value = tri_and(truth(value), truth(right))
            elif symbol == "||":
                value = tri_or(truth(value), truth(right))
            else:
                value = compare_values(symbol, value, right)
        return value

    try:
        advance()
        result = read()
        return truth(result) if current is None else None
    except (ValueError, RecursionError):
        return None


REGEXP_ALTERNATIVE = re.compile(r"\^?[\w .-]*(?:\.\*[\w .-]*){0,2}\$?")


def regexp_matches(pattern, text, nocase=False):
    # These patterns share the same meaning in Tcl ARE and Python regex syntax.
    if not all(REGEXP_ALTERNATIVE.fullmatch(part) for part in pattern.split("|")):
        return None
    flags = re.DOTALL | (re.IGNORECASE if nocase else 0)
    return re.search(pattern.replace("$", r"\Z"), text, flags) is not None


def if_parts(words):
    index = 1
    keyword = words[0]
    while index < len(words):
        token = words[index]
        if token.kind == "" and token.text == "else":
            if index + 1 < len(words):
                yield token, None, words[index + 1]
            break
        if token.kind == "" and token.text == "elseif":
            keyword = token
            index += 1
            continue
        body = index + 1
        if body < len(words) and words[body].kind == "" and words[body].text == "then":
            body += 1
        if body >= len(words):
            break
        yield keyword, token, words[body]
        index = body + 1


def switch_parts(args):
    mode = "-exact"
    nocase = False
    index = 0
    while index < len(args) and args[index].kind == "" and args[index].text.startswith("-"):
        option = args[index].text
        index += 1
        if option == "--":
            break
        if option == "-nocase":
            nocase = True
        elif option in {"-exact", "-glob", "-regexp"}:
            mode = option
        else:
            return None
    if index >= len(args):
        return None
    selector, *items = args[index:]
    literal = len(items) == 1 and items[0].kind == "{"
    if literal:
        block = items[0]
        spans = list_spans(block.text)
        if spans is None:
            return None
        breaks = [match.start() for match in re.finditer("\n", block.text)]
        items = []
        for start, end in spans:
            raw = block.text[start:end]
            kind = raw[0] if raw[0] in '{"' else ""
            items.append(Word(raw[1:-1] if kind else raw, kind, block.line + bisect_right(breaks, start),
                              block.line + bisect_right(breaks, end - 1), block.offset + 1 + start))
    if not items or len(items) % 2 or items[-1].text == "-":
        return None
    arms = list(zip(items[::2], items[1::2]))
    if any(body.kind != "{" and body.text != "-" for _, body in arms):
        return None
    return selector, arms, mode, nocase, literal
