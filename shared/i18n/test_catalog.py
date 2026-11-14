"""Check literal Rust errors by tokenizing arguments, including nested status expressions."""
import ast
import json
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]
TOKEN = re.compile(
    r'(?P<comment>//[^\n]*|/\*[\s\S]*?\*/)'
    r'|(?P<raw>r(?P<hash>\#{0,16})"[\s\S]*?"(?P=hash))'
    r"|(?P<char>'(?:\\.|[^'\\])')"
    r'|(?P<string>"(?:\\.|[^"\\])*")'
    r'|(?P<identifier>[A-Za-z_]\w*)|(?P<punct>[^\s])'
)


def tokens(source):
    result = []
    position = 0
    while match := TOKEN.search(source, position):
        position = match.end()
        if match.lastgroup == "comment":
            if match.group().startswith("/*"):
                depth = 1
                position = match.start() + 2
                while position < len(source) and depth:
                    if source.startswith("/*", position):
                        depth += 1
                        position += 2
                    elif source.startswith("*/", position):
                        depth -= 1
                        position += 2
                    else:
                        position += 1
            continue
        result.append((match.lastgroup, match.group(), match.start()))
    return result


def production_tokens(source):
    source_tokens = tokens(source)
    result = []
    index = 0
    while index < len(source_tokens):
        prefix = [token[1] for token in source_tokens[index:index + 8]]
        if prefix == ["#", "[", "cfg", "(", "test", ")", "]", "mod"]:
            index += 8
            while source_tokens[index][1] != "{":
                index += 1
            depth = 0
            while index < len(source_tokens):
                value = source_tokens[index][1]
                index += 1
                if value == "{":
                    depth += 1
                elif value == "}":
                    depth -= 1
                    if depth == 0:
                        break
        else:
            result.append(source_tokens[index])
            index += 1
    return result


def arguments(source_tokens, opening):
    parsed, current, stack = [], [], []
    for kind, value, position in source_tokens[opening + 1:]:
        if kind == "punct":
            if value in "([{":
                stack.append(value)
            elif value in ")]}":
                if not stack:
                    return [*parsed, current]
                stack.pop()
            elif value == "," and not stack:
                parsed.append(current)
                current = []
                continue
        current.append((kind, value, position))
    raise ValueError("Unclosed Rust call")


def string_value(token):
    kind, value, _ = token
    if kind == "raw":
        return re.sub(r'^r\#*"|"\#*$', "", value)
    return ast.literal_eval(value)


def literal_errors(source):
    source_tokens = production_tokens(source)
    for index, token in enumerate(source_tokens[:-1]):
        if token[1] != "err_resp" or source_tokens[index + 1][1] != "(":
            continue
        if index > 0 and source_tokens[index - 1][1] == "fn":
            continue
        message = arguments(source_tokens, index + 1)[1]
        if message[0][0] in ("string", "raw"):
            literals = [message[0]]
        elif message[0][1] in ("if", "match"):
            literals = [value for value in message if value[0] in ("string", "raw")
                        and re.search(r"[\u4e00-\u9fff]", string_value(value))]
        elif [value[1] for value in message[:4]] == ["String", ":", ":", "from"]:
            literals = [value for value in message if value[0] in ("string", "raw")]
        else:
            continue
        for literal in literals:
            yield source.count("\n", 0, literal[2]) + 1, string_value(literal)


class CatalogCoverageTests(unittest.TestCase):
    def test_nested_arguments_strings_and_comments_do_not_hide_literals(self):
        source = r'''
        // err_resp(StatusCode::BAD_REQUEST, "not executable");
        /* outer /* inner */ err_resp(status, "not executable either"); */
        err_resp(StatusCode::from_u16(response.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY), "转换结果不存在或不属于当前账号");
        err_resp(select_status((1, 2), "a,b"), r#"原文(含逗号,括号)"#);
        err_resp(status, if ready { "静态错误一" } else { "静态错误二" });
        err_resp(status, String::from("包装字符串"));
        #[cfg(test)] mod tests { fn fixture() { err_resp(status, "test-only"); } }
        '''
        self.assertEqual([value for _, value in literal_errors(source)], [
            "转换结果不存在或不属于当前账号", "原文(含逗号,括号)",
            "静态错误一", "静态错误二", "包装字符串",
        ])

    def test_all_literal_core_and_drive_errors_have_catalog_entries(self):
        catalogue = json.loads((ROOT / "shared/i18n/messages.json").read_text(encoding="utf-8"))
        known = {translations["zh-CN"] for translations in catalogue.values()}
        missing = []
        count = 0
        for directory in (ROOT / "gateway/core/src", ROOT / "services/drive/src"):
            for path in sorted(directory.glob("*.rs")):
                for line, message in literal_errors(path.read_text(encoding="utf-8")):
                    count += 1
                    if message not in known:
                        missing.append(f"{path.relative_to(ROOT)}:{line}: {message}")
        self.assertGreater(count, 200, "Rust source directories were not checked")
        self.assertEqual(missing, [], "Unregistered static errors:\n" + "\n".join(missing))


if __name__ == "__main__":
    unittest.main()
