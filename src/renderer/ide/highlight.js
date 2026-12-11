/* CLASP IDE — dependency-free, stateful syntax highlighter (window.ClaspIDE).
 *
 * Public surface (editor.js consumes it):
 *   ClaspIDE.detectLanguage(path)                       -> canonical language id
 *   ClaspIDE.highlight(text, language)                  -> HTML string (escaped)
 *   ClaspIDE.highlightLines(lines, language)            -> string[] (one HTML per line)
 *   ClaspIDE.highlightLinesStateful(lines, language)    -> { html: string[], states: any[] }
 *   ClaspIDE.lexStates(lines, language)                 -> any[] (state *before* each line)
 *   ClaspIDE.matchBracket(lines, states, language, line, col) -> { line, col } | null
 *   ClaspIDE.languageInfo(language)                     -> { id, label, lineComment, blockComment, indent }
 *
 * Rules:
 *   - Every character of user content is HTML-escaped (& < >). We never emit
 *     user text outside a text node, and span class names are internal constants.
 *   - Tokenizing is per line with carried state (block comments, multi-line
 *     strings/template literals, HTML comments/tags, fenced markdown blocks…).
 *   - Language table is data-driven; no dependencies, no DOM access here.
 */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});

  // ---------------------------------------------------------------- escaping

  const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const esc = (text) => String(text).replace(/[&<>]/g, (ch) => HTML_ESC[ch]);

  const TOKEN_CLASSES = [
    "t-kw", "t-str", "t-num", "t-com", "t-fn",
    "t-type", "t-attr", "t-punct", "t-tag", "t-var", "t-meta",
  ];

  // ------------------------------------------------------------- small tools

  function set(words) {
    return new Set(String(words || "").trim().split(/\s+/).filter(Boolean));
  }
  function union(...sets) {
    const out = new Set();
    for (const one of sets) for (const item of one) out.add(item);
    return out;
  }

  function isIdStart(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
  }
  function isIdPart(code) {
    return isIdStart(code) || (code >= 48 && code <= 57);
  }

  const PUNCT_CHARS = "{}[]();,.:?!=<>+-*/%&|^~@#`'\"\\";
  function isPunctCode(code) {
    return code < 128 && PUNCT_CHARS.includes(String.fromCharCode(code));
  }

  // Number literals: decimal/hex/bin/oct with `_` separators + type suffixes.
  const NUM_RE =
    /(?:0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)(?:[uUlLfFdDmMjJ]+)?/y;

  function matchNumber(line, at) {
    NUM_RE.lastIndex = at;
    const m = NUM_RE.exec(line);
    return m && m.index === at ? m[0].length : 0;
  }

  /** Find `delim` in line at/after `from`, honouring an escape character and
   *  SQL-style doubled delimiters. Returns { found, end }. */
  function findStringEnd(line, from, delim, escChar, dq) {
    let j = from;
    const n = line.length;
    while (j < n) {
      const ch = line[j];
      if (escChar && ch === escChar) {
        j += 2;
        continue;
      }
      if (dq && delim.length === 1 && ch === delim && line[j + 1] === delim) {
        j += 2;
        continue;
      }
      if (line.startsWith(delim, j)) return { found: true, end: j + delim.length };
      j++;
    }
    return { found: false, end: n };
  }

  /** Consume a string token starting at `start`; carries state when unclosed. */
  function scanStringToken(line, start, spec, st, add) {
    const close = spec.close || spec.open;
    const escChar = spec.esc === undefined ? "\\" : spec.esc;
    let j = start + spec.open.length;
    let closed = false;
    while (j < line.length) {
      const ch = line[j];
      if (escChar && ch === escChar) {
        j += 2;
        continue;
      }
      if (spec.dq && close.length === 1 && ch === close && line[j + 1] === close) {
        j += 2;
        continue;
      }
      if (line.startsWith(close, j)) {
        j += close.length;
        closed = true;
        break;
      }
      j++;
    }
    if (j > line.length) j = line.length;
    if (!closed) {
      st.q = close;
      st.qe = escChar || null;
      st.qd = !!spec.dq;
    }
    add(start, j, spec.cls || "t-str");
    return j;
  }

  // --------------------------------------------------------- language table

  const LANG = Object.create(null);
  const ALIASES = Object.create(null);

  function def(id, label, cfg) {
    cfg = cfg || {};
    cfg.id = id;
    cfg.label = label;
    cfg.mode = cfg.mode || "generic";
    cfg.keywords = cfg.keywords || set("");
    cfg.types = cfg.types || set("");
    cfg.literals = cfg.literals || set("");
    cfg.lineComment = cfg.lineComment || null;
    cfg.blockComment = cfg.blockComment || null;
    cfg.strings = cfg.strings || [];
    cfg.indent = cfg.indent || { kind: "spaces", width: 2 };
    cfg.funcCall = cfg.funcCall !== false;
    cfg.typeUpper = cfg.typeUpper !== false;
    const byFirst = new Map();
    for (const spec of cfg.strings) {
      const first = spec.open[0];
      if (!byFirst.has(first)) byFirst.set(first, []);
      byFirst.get(first).push(spec);
    }
    for (const arr of byFirst.values()) arr.sort((a, b) => b.open.length - a.open.length);
    cfg.stringByFirst = byFirst;
    LANG[id] = cfg;
    return cfg;
  }

  /** String spec helper. `esc === null` disables backslash escapes. */
  function S(open, escChar, extra) {
    const spec = { open, close: open, esc: escChar === undefined ? "\\" : escChar };
    if (extra) Object.assign(spec, extra);
    return spec;
  }

  const JS_KW = set(
    "as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static switch this throw try typeof var void while with yield",
  );
  const TS_KW = set(
    "abstract any asserts bigint boolean constructor declare enum global implements infer interface is keyof module namespace never number object override private protected public readonly satisfies string symbol type undefined unique unknown",
  );
  const JS_LIT = set("true false null undefined NaN Infinity");
  const JS_TYPES = set(
    "Array Object Function Promise Map Set WeakMap WeakSet Date RegExp Error JSON Math Number String Boolean Symbol BigInt Proxy Reflect Intl",
  );

  def("ts", "TS", {
    keywords: union(JS_KW, TS_KW),
    types: union(JS_TYPES, set("Readonly Partial Required Pick Record Exclude Extract Omit Awaited")),
    literals: JS_LIT,
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S("`"), S('"'), S("'")],
    indent: { kind: "spaces", width: 2 },
  });
  def("tsx", "TSX", Object.assign({}, LANG.ts, { id: "tsx", label: "TSX" }));
  LANG.tsx.id = "tsx";
  LANG.tsx.label = "TSX";
  def("js", "JS", {
    keywords: JS_KW,
    types: JS_TYPES,
    literals: JS_LIT,
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S("`"), S('"'), S("'")],
    indent: { kind: "spaces", width: 2 },
  });
  def("jsx", "JSX", Object.assign({}, LANG.js, { id: "jsx", label: "JSX" }));
  LANG.jsx.id = "jsx";
  LANG.jsx.label = "JSX";

  const PY_KW = set(
    "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case",
  );
  def("py", "PY", {
    keywords: PY_KW,
    literals: set("True False None NotImplemented Ellipsis"),
    lineComment: ["#"],
    pyPrefix: true,
    decorator: "@",
    strings: [],
    indent: { kind: "spaces", width: 4 },
  });

  def("go", "GO", {
    keywords: set(
      "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
    ),
    types: set(
      "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable",
    ),
    literals: set("true false nil iota"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S("`", null), S('"'), S("'")],
    indent: { kind: "tab", width: 1 },
  });

  def("rs", "RS", {
    keywords: set(
      "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
    ),
    types: set(
      "bool char str String i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 Vec Option Result Box String HashMap HashSet Rc Arc",
    ),
    literals: set("true false None Some Ok Err"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"')],
    decorator: "#",
    indent: { kind: "spaces", width: 4 },
  });

  def("sh", "SH", {
    keywords: set(
      "if then else elif fi case esac for while until do done function in select time local export readonly declare return break continue shift trap set unset source alias eval exec exit typeset",
    ),
    lineComment: ["#"],
    blockComment: null,
    strings: [S('"'), S("'", null), S("`")],
    varPrefix: "$",
    indent: { kind: "spaces", width: 2 },
  });

  def("ps1", "PS1", {
    keywords: set(
      "begin break catch class continue data define do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in param process return static switch throw trap try until using var while",
    ),
    types: set("int string bool array hashtable psobject scriptblock void"),
    literals: set("$true $false $null true false null"),
    lineComment: ["#"],
    blockComment: [["<#", "#>"]],
    strings: [S('"', "`"), S("'", null)],
    varPrefix: "$",
    indent: { kind: "spaces", width: 4 },
  });

  def("rb", "RB", {
    keywords: set(
      "alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield require require_relative attr_reader attr_writer attr_accessor include extend prepend private protected public",
    ),
    literals: set("true false nil __FILE__ __LINE__"),
    lineComment: ["#"],
    blockComment: null,
    strings: [S('"'), S("'")],
    varPrefix: "$@",
    indent: { kind: "spaces", width: 2 },
  });

  def("php", "PHP", {
    keywords: set(
      "abstract and array as break callable catch class clone const continue declare default die do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield from",
    ),
    literals: set("true false null TRUE FALSE NULL"),
    types: set("int float string bool array object mixed void callable iterable self static parent"),
    lineComment: ["//", "#"],
    blockComment: [["/*", "*/"]],
    strings: [S('"'), S("'")],
    varPrefix: "$",
    indent: { kind: "spaces", width: 4 },
  });

  const C_KW = set(
    "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Complex _Atomic",
  );
  const C_TYPES = set(
    "size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t bool true false NULL FILE va_list",
  );
  def("c", "C", {
    keywords: C_KW,
    types: C_TYPES,
    literals: set("true false NULL"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"'), S("'")],
    preprocessor: true,
    indent: { kind: "spaces", width: 4 },
  });
  def("cpp", "CPP", {
    keywords: union(
      C_KW,
      set(
        "alignas alignof and and_eq asm bitand bitor bool catch char8_t char16_t char32_t class compl consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export false friend mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public reinterpret_cast requires static_assert static_cast template this thread_local throw true try typeid typename using virtual wchar_t xor xor_eq",
      ),
    ),
    types: union(
      C_TYPES,
      set(
        "string vector map set unordered_map unordered_set shared_ptr unique_ptr weak_ptr optional variant tuple pair array deque list",
      ),
    ),
    literals: set("true false nullptr NULL"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"'), S("'")],
    preprocessor: true,
    indent: { kind: "spaces", width: 4 },
  });

  def("java", "JAVA", {
    keywords: set(
      "abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public return static strictfp super switch synchronized this throw throws transient try var void volatile while record sealed permits yield true false null",
    ),
    types: set(
      "boolean byte char double float int long short String Object Integer Long Double Float Boolean Character List Map Set ArrayList HashMap HashSet Optional Stream",
    ),
    literals: set("true false null"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"'), S("'")],
    decorator: "@",
    indent: { kind: "spaces", width: 4 },
  });

  def("cs", "CS", {
    keywords: set(
      "abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach goto if implicit in interface internal is lock namespace new operator out override params private protected public readonly ref return sealed sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using virtual void volatile while var record init get set value yield",
    ),
    types: set(
      "bool byte char decimal double float int long object sbyte short string uint ulong ushort void Task Func Action List Dictionary IEnumerable IList IDictionary Nullable",
    ),
    literals: set("true false null"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"'), S("'")],
    varPrefix: "@",
    indent: { kind: "spaces", width: 4 },
  });

  def("kt", "KT", {
    keywords: set(
      "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while by catch constructor delegate dynamic field file finally get import init param property receiver set setparam where actual abstract annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg",
    ),
    types: set("Any Unit Nothing Int Long Short Byte Double Float Boolean Char String Array List MutableList Map MutableMap Set Pair Triple"),
    literals: set("true false null"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"""'), S('"'), S("'")],
    decorator: "@",
    indent: { kind: "spaces", width: 4 },
  });

  def("swift", "SWIFT", {
    keywords: set(
      "associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as catch is super self Self throw throws try async await some any actor",
    ),
    types: set("Bool Int Double Float String Character Array Dictionary Set Optional Result Error Void"),
    literals: set("true false nil"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"""'), S('"')],
    decorator: "@",
    indent: { kind: "spaces", width: 4 },
  });

  def("dart", "DART", {
    keywords: set(
      "abstract as assert async await break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory final finally for Function get hide if implements import in interface is late library mixin new null on operator part required rethrow return sealed set show static super switch sync this throw throw true try typedef var void while with yield",
    ),
    types: set("bool int double num String List Map Set Future Stream Object dynamic void Iterable"),
    literals: set("true false null"),
    lineComment: ["//"],
    blockComment: [["/*", "*/"]],
    strings: [S('"""'), S("'''"), S('"'), S("'")],
    decorator: "@",
    indent: { kind: "spaces", width: 2 },
  });

  def("lua", "LUA", {
    keywords: set("and break do else elseif end false for function goto if in local nil not or repeat return then true until while"),
    literals: set("true false nil"),
    lineComment: ["--"],
    blockComment: [["--[[", "]]"]],
    strings: [S('"'), S("'"), { open: "[[", close: "]]", esc: null }],
    indent: { kind: "spaces", width: 2 },
  });

  def("sql", "SQL", {
    keywords: set(
      "select from where insert into values update set delete create table alter drop index view join inner left right outer full on as and or not null is in between like ilike exists group by having order asc desc limit offset union all distinct case when then else end primary key foreign references default unique check constraint begin commit rollback transaction if while declare function procedure return returns language grant revoke with recursive over partition window using natural cross cascade restrict",
    ),
    types: set(
      "int integer bigint smallint tinyint varchar char text nvarchar nchar date datetime timestamp time decimal numeric float real double boolean bit blob json uuid serial bigserial",
    ),
    literals: set("null true false"),
    lineComment: ["--"],
    blockComment: [["/*", "*/"]],
    strings: [S("'", null, { dq: true }), S('"')],
    caseInsensitive: true,
    indent: { kind: "spaces", width: 2 },
  });

  def("json", "JSON", { mode: "json", indent: { kind: "spaces", width: 2 } });
  def("css", "CSS", {
    mode: "css",
    blockComment: [["/*", "*/"]],
    indent: { kind: "spaces", width: 2 },
  });
  def("scss", "SCSS", {
    mode: "css",
    blockComment: [["/*", "*/"]],
    lineComment: ["//"],
    indent: { kind: "spaces", width: 2 },
  });
  def("html", "HTML", {
    mode: "html",
    blockComment: [["<!--", "-->"]],
    indent: { kind: "spaces", width: 2 },
  });
  def("xml", "XML", {
    mode: "html",
    blockComment: [["<!--", "-->"]],
    indent: { kind: "spaces", width: 2 },
  });
  def("svg", "SVG", {
    mode: "html",
    blockComment: [["<!--", "-->"]],
    indent: { kind: "spaces", width: 2 },
  });
  def("md", "MD", {
    mode: "md",
    blockComment: [["<!--", "-->"]],
    indent: { kind: "spaces", width: 2 },
  });
  def("yaml", "YAML", {
    mode: "config",
    configMode: "yaml",
    commentChars: new Set(["#"]),
    lineComment: ["#"],
    indent: { kind: "spaces", width: 2 },
  });
  def("toml", "TOML", {
    mode: "config",
    configMode: "toml",
    commentChars: new Set(["#"]),
    lineComment: ["#"],
    indent: { kind: "spaces", width: 2 },
  });
  def("ini", "INI", {
    mode: "config",
    configMode: "ini",
    commentChars: new Set([";", "#"]),
    lineComment: [";"],
    indent: { kind: "spaces", width: 2 },
  });
  def("env", "ENV", {
    mode: "config",
    configMode: "env",
    commentChars: new Set(["#"]),
    lineComment: ["#"],
    indent: { kind: "spaces", width: 2 },
  });
  def("plaintext", "TEXT", { mode: "plain", indent: { kind: "spaces", width: 2 } });

  const aliasPairs = [
    ["typescript", "ts"], ["javascript", "js"], ["ecmascript", "js"], ["mjs", "js"], ["cjs", "js"],
    ["node", "js"], ["tsx", "tsx"], ["jsx", "jsx"], ["jsonc", "json"], ["json5", "json"],
    ["markdown", "md"], ["mdx", "md"], ["yml", "yaml"], ["sass", "scss"], ["less", "scss"],
    ["htm", "html"], ["xhtml", "html"], ["powershell", "ps1"], ["pwsh", "ps1"],
    ["shell", "sh"], ["bash", "sh"], ["zsh", "sh"], ["python", "py"], ["golang", "go"],
    ["rust", "rs"], ["ruby", "rb"], ["csharp", "cs"], ["c#", "cs"], ["c++", "cpp"],
    ["cplusplus", "cpp"], ["text", "plaintext"], ["txt", "plaintext"], ["plain", "plaintext"],
    ["none", "plaintext"], ["", "plaintext"],
  ];
  for (const [alias, id] of aliasPairs) ALIASES[alias] = id;

  function resolveLang(language) {
    const key = String(language == null ? "" : language).trim().toLowerCase();
    const id = ALIASES[key] || key;
    return LANG[id] ? id : "plaintext";
  }
  function langOf(language) {
    return LANG[resolveLang(language)];
  }

  function languageInfo(language) {
    const cfg = langOf(language);
    return {
      id: cfg.id,
      label: cfg.label,
      lineComment: cfg.lineComment ? cfg.lineComment[0] : null,
      blockComment: cfg.blockComment ? cfg.blockComment[0].slice() : null,
      indent: { kind: cfg.indent.kind, width: cfg.indent.width },
      mode: cfg.mode,
    };
  }

  function detectLanguage(path) {
    const posix = String(path == null ? "" : path).replace(/\\/g, "/");
    const slash = posix.lastIndexOf("/");
    const base = (slash >= 0 ? posix.slice(slash + 1) : posix).toLowerCase();
    if (!base) return "plaintext";
    if (base === ".env" || base.startsWith(".env.")) return "env";
    const named = {
      "dockerfile": "plaintext",
      "makefile": "plaintext",
      ".gitignore": "plaintext",
      ".gitattributes": "plaintext",
      ".npmrc": "ini",
      ".editorconfig": "ini",
      ".gitconfig": "ini",
      "package-lock.json": "json",
      "tsconfig.json": "json",
      "jsconfig.json": "json",
      "cmakelists.txt": "plaintext",
    };
    if (named[base]) return named[base];
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot + 1) : "";
    const map = {
      ts: "ts", tsx: "tsx", mts: "ts", cts: "ts",
      js: "js", mjs: "js", cjs: "js", jsx: "jsx",
      json: "json", jsonc: "json", json5: "json",
      md: "md", markdown: "md", mdx: "md",
      css: "css", scss: "scss", sass: "scss", less: "scss",
      html: "html", htm: "html", xhtml: "html",
      xml: "xml", svg: "svg",
      py: "py", pyw: "py", pyi: "py",
      go: "go", mod: "plaintext",
      rs: "rs",
      sh: "sh", bash: "sh", zsh: "sh", fish: "sh", ksh: "sh",
      ps1: "ps1", psm1: "ps1", psd1: "ps1",
      yml: "yaml", yaml: "yaml",
      toml: "toml",
      sql: "sql",
      c: "c", h: "c",
      cpp: "cpp", cc: "cpp", cxx: "cpp", "c++": "cpp", hpp: "cpp", hxx: "cpp", hh: "cpp",
      java: "java", cs: "cs", rb: "rb", ruby: "rb", php: "php", phtml: "php",
      kt: "kt", kts: "kt", swift: "swift", dart: "dart", lua: "lua",
      ini: "ini", cfg: "ini", conf: "ini", properties: "ini", gitconfig: "ini",
      env: "env",
      txt: "plaintext", log: "plaintext", lock: "plaintext", license: "plaintext",
    };
    return map[ext] || "plaintext";
  }

  // ---------------------------------------------------------------- scanners
  //
  // Every scanner returns { tokens, state } (tokens null when wantTokens is
  // false). A token is { f, t, c } — [f, t) character range and class or null.
  // The returned state object is always fresh; scanners never mutate `prev`.

  function scanGeneric(line, cfg, prev, wantTokens) {
    const base = prev || {};
    const st = { b: base.b || null, q: base.q || null, qe: base.qe || null, qd: !!base.qd };
    const toks = wantTokens ? [] : null;
    const n = line.length;
    let i = 0;
    let plainFrom = 0;
    const add = (f, t, c) => {
      if (!toks || f >= t) return;
      if (f > plainFrom) toks.push({ f: plainFrom, t: f, c: null });
      toks.push({ f, t, c });
      plainFrom = t;
    };
    const flush = () => {
      if (toks && plainFrom < n) toks.push({ f: plainFrom, t: n, c: null });
    };

    while (i < n) {
      // carry: block comment
      if (st.b) {
        const idx = line.indexOf(st.b, i);
        if (idx < 0) {
          add(i, n, "t-com");
          i = n;
          break;
        }
        add(i, idx + st.b.length, "t-com");
        i = idx + st.b.length;
        st.b = null;
        continue;
      }
      // carry: multi-line string / template literal
      if (st.q) {
        const found = findStringEnd(line, i, st.q, st.qe, st.qd);
        if (!found.found) {
          add(i, n, "t-str");
          i = n;
          break;
        }
        add(i, found.end, "t-str");
        i = found.end;
        st.q = null;
        st.qe = null;
        st.qd = false;
        continue;
      }

      const code = line.charCodeAt(i);
      if (code === 32 || code === 9 || code === 13) {
        i++;
        continue;
      }

      // block comments are checked before line comments (Lua `--[[` vs `--`).
      let matched = false;
      if (cfg.blockComment) {
        for (const pair of cfg.blockComment) {
          const open = pair[0];
          if (!line.startsWith(open, i)) continue;
          const close = pair[1];
          const idx = line.indexOf(close, i + open.length);
          if (idx < 0) {
            add(i, n, "t-com");
            st.b = close;
            i = n;
          } else {
            add(i, idx + close.length, "t-com");
            i = idx + close.length;
          }
          matched = true;
          break;
        }
        if (matched) continue;
      }
      if (cfg.lineComment) {
        for (const token of cfg.lineComment) {
          if (line.startsWith(token, i)) {
            add(i, n, "t-com");
            i = n;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
      if (cfg.preprocessor && line[i] === "#") {
        let j = i + 1;
        while (j < n && (line[j] === " " || line[j] === "\t")) j++;
        while (j < n && isIdPart(line.charCodeAt(j))) j++;
        add(i, j, "t-meta");
        i = j;
        continue;
      }
      if (cfg.pyPrefix) {
        const spec = pyStringSpec(line, i);
        if (spec) {
          i = scanStringToken(line, i, spec, st, add);
          continue;
        }
      }
      const specs = cfg.stringByFirst.get(line[i]);
      if (specs) {
        let handled = false;
        for (const spec of specs) {
          if (!line.startsWith(spec.open, i)) continue;
          i = scanStringToken(line, i, spec, st, add);
          handled = true;
          break;
        }
        if (handled) continue;
      }
      if (cfg.decorator && line[i] === cfg.decorator && isIdStart(line.charCodeAt(i + 1))) {
        let j = i + 1;
        while (j < n && isIdPart(line.charCodeAt(j))) j++;
        add(i, j, "t-meta");
        i = j;
        continue;
      }
      if (cfg.varPrefix && cfg.varPrefix.includes(line[i]) && isIdStart(line.charCodeAt(i + 1))) {
        let j = i + 1;
        while (j < n && isIdPart(line.charCodeAt(j))) j++;
        add(i, j, "t-var");
        i = j;
        continue;
      }
      if (code >= 48 && code <= 57) {
        const len = matchNumber(line, i);
        if (len > 0) {
          add(i, i + len, "t-num");
          i += len;
          continue;
        }
      }
      if (isIdStart(code)) {
        let j = i + 1;
        while (j < n && isIdPart(line.charCodeAt(j))) j++;
        const word = line.slice(i, j);
        const lookup = cfg.caseInsensitive ? word.toLowerCase() : word;
        let cls = null;
        if (cfg.keywords.has(lookup) || cfg.literals.has(lookup)) cls = "t-kw";
        else if (cfg.types.has(lookup)) cls = "t-type";
        else if (cfg.typeUpper) {
          const first = word.charCodeAt(0);
          if (first >= 65 && first <= 90) cls = "t-type";
        }
        if (!cls && cfg.funcCall) {
          let k = j;
          while (k < n && (line.charCodeAt(k) === 32 || line.charCodeAt(k) === 9)) k++;
          if (line[k] === "(") cls = "t-fn";
        }
        if (cls) add(i, j, cls);
        i = j;
        continue;
      }
      if (isPunctCode(code)) {
        let j = i + 1;
        while (j < n && isPunctCode(line.charCodeAt(j))) j++;
        add(i, j, "t-punct");
        i = j;
        continue;
      }
      i++;
    }
    flush();
    return { tokens: toks, state: st };
  }

  function pyStringSpec(line, at) {
    const n = line.length;
    let p = at;
    let prefix = "";
    while (p < n && p - at < 2 && "rRbBuUfF".includes(line[p])) {
      prefix += line[p];
      p++;
    }
    const q = line[p];
    if (q !== '"' && q !== "'") return null;
    if (p >= n) return null;
    const triple = line.startsWith(q + q + q, p);
    const quote = triple ? q + q + q : q;
    return {
      open: prefix + quote,
      close: quote,
      esc: /[rR]/.test(prefix) ? null : "\\",
    };
  }

  // --- JSON -----------------------------------------------------------------

  function scanJson(line, cfg, prev, wantTokens) {
    const base = prev || {};
    const st = { q: base.q || null, qe: base.qe || null, qd: false };
    const toks = wantTokens ? [] : null;
    const n = line.length;
    let i = 0;
    let plainFrom = 0;
    const add = (f, t, c) => {
      if (!toks || f >= t) return;
      if (f > plainFrom) toks.push({ f: plainFrom, t: f, c: null });
      toks.push({ f, t, c });
      plainFrom = t;
    };
    const flush = () => {
      if (toks && plainFrom < n) toks.push({ f: plainFrom, t: n, c: null });
    };
    while (i < n) {
      if (st.q) {
        const found = findStringEnd(line, i, st.q, st.qe, false);
        if (!found.found) {
          add(i, n, "t-str");
          i = n;
          break;
        }
        add(i, found.end, "t-str");
        i = found.end;
        st.q = null;
        st.qe = null;
        continue;
      }
      const code = line.charCodeAt(i);
      if (code === 32 || code === 9 || code === 13) {
        i++;
        continue;
      }
      if (line[i] === '"') {
        const found = findStringEnd(line, i + 1, '"', "\\", false);
        const end = found.found ? found.end : n;
        let k = end;
        while (k < n && (line[k] === " " || line[k] === "\t")) k++;
        add(i, end, line[k] === ":" ? "t-attr" : "t-str");
        if (!found.found) {
          st.q = '"';
          st.qe = "\\";
        }
        i = end;
        continue;
      }
      if (code >= 48 && code <= 57) {
        const len = matchNumber(line, i);
        if (len > 0) {
          add(i, i + len, "t-num");
          i += len;
          continue;
        }
      }
      if (isIdStart(code)) {
        let j = i + 1;
        while (j < n && isIdPart(line.charCodeAt(j))) j++;
        const word = line.slice(i, j);
        if (word === "true" || word === "false" || word === "null") add(i, j, "t-kw");
        i = j;
        continue;
      }
      if (isPunctCode(code)) {
        let j = i + 1;
        while (j < n && isPunctCode(line.charCodeAt(j))) j++;
        add(i, j, "t-punct");
        i = j;
        continue;
      }
      i++;
    }
    flush();
    return { tokens: toks, state: st };
  }

  // --- CSS / SCSS -----------------------------------------------------------

  function scanCss(line, cfg, prev, wantTokens) {
    const base = prev || {};
    const st = { b: base.b || null };
    const toks = wantTokens ? [] : null;
    const n = line.length;
    let i = 0;
    let plainFrom = 0;
    const add = (f, t, c) => {
      if (!toks || f >= t) return;
      if (f > plainFrom) toks.push({ f: plainFrom, t: f, c: null });
      toks.push({ f, t, c });
      plainFrom = t;
    };
    const flush = () => {
      if (toks && plainFrom < n) toks.push({ f: plainFrom, t: n, c: null });
    };
    const identAt = (at) => {
      const code = line.charCodeAt(at);
      if (!isIdStart(code) && !(code >= 48 && code <= 57) && code !== 45) return 0;
      let j = at + 1;
      while (j < n && (isIdPart(line.charCodeAt(j)) || line[j] === "-")) j++;
      return j - at;
    };
    while (i < n) {
      if (st.b) {
        const idx = line.indexOf(st.b, i);
        if (idx < 0) {
          add(i, n, "t-com");
          i = n;
          break;
        }
        add(i, idx + st.b.length, "t-com");
        i = idx + st.b.length;
        st.b = null;
        continue;
      }
      const code = line.charCodeAt(i);
      if (code === 32 || code === 9 || code === 13) {
        i++;
        continue;
      }
      if (line.startsWith("/*", i)) {
        const idx = line.indexOf("*/", i + 2);
        if (idx < 0) {
          add(i, n, "t-com");
          st.b = "*/";
          i = n;
        } else {
          add(i, idx + 2, "t-com");
          i = idx + 2;
        }
        continue;
      }
      if (cfg.lineComment) {
        let lineHit = false;
        for (const token of cfg.lineComment) {
          if (line.startsWith(token, i)) {
            add(i, n, "t-com");
            i = n;
            lineHit = true;
            break;
          }
        }
        if (lineHit) break;
      }
      if (line[i] === '"' || line[i] === "'") {
        i = scanStringToken(line, i, S(line[i]), st, add);
        continue;
      }
      if (line[i] === "@") {
        const len = identAt(i + 1);
        if (len > 0) {
          add(i, i + 1 + len, "t-kw");
          i += 1 + len;
          continue;
        }
      }
      if (line[i] === "!" ) {
        const len = identAt(i + 1);
        if (len > 0) {
          add(i, i + 1 + len, "t-meta");
          i += 1 + len;
          continue;
        }
      }
      if (line.startsWith("--", i) && identAt(i + 2) > 0) {
        const len = identAt(i + 2);
        add(i, i + 2 + len, "t-var");
        i += 2 + len;
        continue;
      }
      if (line[i] === "$" && identAt(i + 1) > 0) {
        const len = identAt(i + 1);
        add(i, i + 1 + len, "t-var");
        i += 1 + len;
        continue;
      }
      if (line[i] === "#") {
        let j = i + 1;
        while (j < n && isIdPart(line.charCodeAt(j))) j++;
        if (j > i + 1) {
          add(i, j, "t-tag");
          i = j;
          continue;
        }
      }
      if (line[i] === "." && code > 0) {
        if (identAt(i + 1) > 0) {
          const len = identAt(i + 1);
          add(i, i + 1 + len, "t-type");
          i += 1 + len;
          continue;
        }
      }
      if ((code >= 48 && code <= 57) || (line[i] === "." && /\d/.test(line[i + 1] || ""))) {
        const len = matchNumber(line, i);
        if (len > 0) {
          let j = i + len;
          while (j < n && /[A-Za-z%]/.test(line[j])) j++;
          add(i, j, "t-num");
          i = j;
          continue;
        }
      }
      const idLen = identAt(i);
      if (idLen > 0) {
        const end = i + idLen;
        let k = end;
        while (k < n && (line[k] === " " || line[k] === "\t")) k++;
        let cls = null;
        if (line[k] === ":" && line[k + 1] !== ":") cls = "t-attr";
        else if (line[k] === "(") cls = "t-fn";
        else if (line[k] === "{") cls = "t-tag";
        if (cls) add(i, end, cls);
        i = end;
        continue;
      }
      if (isPunctCode(code)) {
        let j = i + 1;
        while (j < n && isPunctCode(line.charCodeAt(j))) j++;
        add(i, j, "t-punct");
        i = j;
        continue;
      }
      i++;
    }
    flush();
    return { tokens: toks, state: st };
  }

  // --- HTML / XML / SVG -----------------------------------------------------

  function isHtmlNameStart(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
  }
  function isHtmlNameChar(code) {
    return isHtmlNameStart(code) || (code >= 48 && code <= 57) || code === 45 || code === 58 || code === 46;
  }

  function scanHtml(line, cfg, prev, wantTokens) {
    const base = prev || {};
    const st = { h: base.h || null, q: base.q || null };
    const toks = wantTokens ? [] : null;
    const n = line.length;
    let i = 0;
    let plainFrom = 0;
    const add = (f, t, c) => {
      if (!toks || f >= t) return;
      if (f > plainFrom) toks.push({ f: plainFrom, t: f, c: null });
      toks.push({ f, t, c });
      plainFrom = t;
    };
    const flush = () => {
      if (toks && plainFrom < n) toks.push({ f: plainFrom, t: n, c: null });
    };

    const tagTail = (start) => {
      let j = start;
      while (j < n) {
        if (st.q) {
          const idx = line.indexOf(st.q, j);
          if (idx < 0) {
            add(j, n, "t-str");
            return n;
          }
          add(j, idx + 1, "t-str");
          st.q = null;
          j = idx + 1;
          continue;
        }
        const ch = line[j];
        if (ch === ">") {
          add(j, j + 1, "t-punct");
          st.h = null;
          return j + 1;
        }
        if (ch === "/" && line[j + 1] === ">") {
          add(j, j + 2, "t-punct");
          st.h = null;
          return j + 2;
        }
        if (ch === '"' || ch === "'") {
          const idx = line.indexOf(ch, j + 1);
          if (idx < 0) {
            st.q = ch;
            add(j, n, "t-str");
            return n;
          }
          add(j, idx + 1, "t-str");
          j = idx + 1;
          continue;
        }
        if (ch === "=") {
          add(j, j + 1, "t-punct");
          j++;
          continue;
        }
        const code = line.charCodeAt(j);
        if (isHtmlNameStart(code) || ch === "@" || ch === "[" || ch === "]") {
          let k = j + 1;
          while (k < n && (isHtmlNameChar(line.charCodeAt(k)) || line[k] === "[" || line[k] === "]")) k++;
          add(j, k, "t-attr");
          j = k;
          continue;
        }
        j++;
      }
      return n;
    };

    while (i < n) {
      if (st.h === "com") {
        const idx = line.indexOf("-->", i);
        if (idx < 0) {
          add(i, n, "t-com");
          return { tokens: toks, state: st };
        }
        add(i, idx + 3, "t-com");
        st.h = null;
        i = idx + 3;
        continue;
      }
      if (st.h === "tag") {
        i = tagTail(i);
        continue;
      }
      if (line.startsWith("<!--", i)) {
        const idx = line.indexOf("-->", i + 4);
        if (idx < 0) {
          add(i, n, "t-com");
          st.h = "com";
          return { tokens: toks, state: st };
        }
        add(i, idx + 3, "t-com");
        i = idx + 3;
        continue;
      }
      if (line.startsWith("<!", i)) {
        const idx = line.indexOf(">", i + 2);
        if (idx < 0) {
          add(i, n, "t-meta");
          i = n;
        } else {
          add(i, idx + 1, "t-meta");
          i = idx + 1;
        }
        continue;
      }
      if (line[i] === "<") {
        let nameAt = i + 1;
        if (line[nameAt] === "/") nameAt++;
        if (isHtmlNameStart(line.charCodeAt(nameAt))) {
          add(i, nameAt, "t-punct");
          let k = nameAt + 1;
          while (k < n && isHtmlNameChar(line.charCodeAt(k))) k++;
          add(nameAt, k, "t-tag");
          st.h = "tag";
          i = k;
          continue;
        }
        add(i, i + 1, "t-punct");
        i++;
        continue;
      }
      if (line[i] === "&") {
        const match = /^&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/.exec(line.slice(i, i + 22));
        if (match) {
          add(i, i + match[0].length, "t-meta");
          i += match[0].length;
          continue;
        }
      }
      i++;
    }
    flush();
    return { tokens: toks, state: st };
  }

  // --- markdown -------------------------------------------------------------

  function scanMd(line, cfg, prev, wantTokens) {
    const base = prev || {};
    const st = { fence: base.fence || null };
    const toks = wantTokens ? [] : null;
    const n = line.length;
    let plainFrom = 0;
    const add = (f, t, c) => {
      if (!toks || f >= t) return;
      if (f > plainFrom) toks.push({ f: plainFrom, t: f, c: null });
      toks.push({ f, t, c });
      plainFrom = t;
    };
    const flush = () => {
      if (toks && plainFrom < n) toks.push({ f: plainFrom, t: n, c: null });
    };

    if (st.fence) {
      if (line.trimStart().startsWith(st.fence)) {
        add(0, n, "t-meta");
        st.fence = null;
      } else {
        add(0, n, "t-str");
      }
      flush();
      return { tokens: toks, state: st };
    }
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      add(0, n, "t-meta");
      st.fence = fence[1][0].repeat(3);
      flush();
      return { tokens: toks, state: st };
    }
    if (/^\s*>/.test(line)) {
      add(0, n, "t-com");
      flush();
      return { tokens: toks, state: st };
    }
    if (/^\s*#{1,6}\s/.test(line)) {
      add(0, n, "t-kw");
      flush();
      return { tokens: toks, state: st };
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      add(0, n, "t-meta");
      flush();
      return { tokens: toks, state: st };
    }
    const list = /^(\s*)([-*+]|\d+\.)(\s+)/.exec(line);
    const inlineFrom = list ? list[0].length : 0;
    if (list) add(list[1].length, list[1].length + list[2].length, "t-punct");

    let i = inlineFrom;
    while (i < n) {
      const ch = line[i];
      if (ch === "`") {
        const end = line.indexOf("`", i + 1);
        if (end > i) {
          add(i, end + 1, "t-str");
          i = end + 1;
          continue;
        }
      }
      if (ch === "*" && line[i + 1] === "*") {
        const end = line.indexOf("**", i + 2);
        if (end > i) {
          add(i, end + 2, "t-type");
          i = end + 2;
          continue;
        }
      }
      if (ch === "_" && line[i + 1] === "_") {
        const end = line.indexOf("__", i + 2);
        if (end > i) {
          add(i, end + 2, "t-type");
          i = end + 2;
          continue;
        }
      }
      if (ch === "*") {
        const end = line.indexOf("*", i + 1);
        if (end > i) {
          add(i, end + 1, "t-type");
          i = end + 1;
          continue;
        }
      }
      if (ch === "[") {
        const close = line.indexOf("]", i + 1);
        if (close > i && line[close + 1] === "(") {
          const end = line.indexOf(")", close + 2);
          if (end > close) {
            add(i, end + 1, "t-attr");
            i = end + 1;
            continue;
          }
        }
      }
      if (ch === "<" && /^https?:/i.test(line.slice(i + 1, i + 9))) {
        const end = line.indexOf(">", i + 1);
        if (end > i) {
          add(i, end + 1, "t-attr");
          i = end + 1;
          continue;
        }
      }
      i++;
    }
    flush();
    return { tokens: toks, state: st };
  }

  // --- YAML / TOML / INI / ENV ---------------------------------------------

  function scanConfig(line, cfg, prev, wantTokens) {
    const toks = wantTokens ? [] : null;
    const n = line.length;
    let plainFrom = 0;
    const add = (f, t, c) => {
      if (!toks || f >= t) return;
      if (f > plainFrom) toks.push({ f: plainFrom, t: f, c: null });
      toks.push({ f, t, c });
      plainFrom = t;
    };
    const flush = () => {
      if (toks && plainFrom < n) toks.push({ f: plainFrom, t: n, c: null });
    };
    const mode = cfg.configMode || "yaml";
    const commentChars = cfg.commentChars || new Set(["#"]);

    // Locate an end-of-line comment outside quotes.
    let commentAt = -1;
    let quote = "";
    for (let k = 0; k < n; k++) {
      const ch = line[k];
      if (quote) {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (commentChars.has(ch)) {
        commentAt = k;
        break;
      }
    }
    const end = commentAt >= 0 ? commentAt : n;

    let i = 0;
    while (i < end && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= end) {
      if (commentAt >= 0) add(commentAt, n, "t-com");
      flush();
      return { tokens: toks, state: {} };
    }

    if ((mode === "toml" || mode === "ini") && line[i] === "[") {
      const close = line.indexOf("]", i);
      if (close >= 0 && close < end) {
        add(i, close + 1, "t-type");
        i = close + 1;
      }
    } else if (mode === "yaml") {
      while (i < end && line[i] === "-") {
        add(i, i + 1, "t-punct");
        i++;
        while (i < end && line[i] === " ") i++;
      }
      if (line[i] === "&" || line[i] === "*") {
        let j = i + 1;
        while (j < end && /[A-Za-z0-9_.-]/.test(line[j])) j++;
        add(i, j, "t-meta");
        i = j;
      }
    }

    // key = value / key: value
    let keyEnd = -1;
    if (i < end) {
      let inQuote = "";
      for (let j = i; j < end; j++) {
        const ch = line[j];
        if (inQuote) {
          if (ch === inQuote) inQuote = "";
          continue;
        }
        if (ch === '"' || ch === "'") {
          inQuote = ch;
          continue;
        }
        if (mode === "yaml") {
          if (ch === ":" && line[j + 1] !== ":" && (line[j + 1] === " " || line[j + 1] === "\t" || j + 1 >= end)) {
            keyEnd = j;
            break;
          }
        } else if (ch === "=") {
          keyEnd = j;
          break;
        }
      }
    }
    if (keyEnd > i) {
      let keyTrimEnd = keyEnd;
      while (keyTrimEnd > i && (line[keyTrimEnd - 1] === " " || line[keyTrimEnd - 1] === "\t")) keyTrimEnd--;
      add(i, keyTrimEnd, "t-attr");
      add(keyEnd, keyEnd + 1, "t-punct");
      i = keyEnd + 1;
    }

    if (mode === "env" || mode === "ini") {
      if (i < end) add(i, end, "t-str");
      if (commentAt >= 0) add(commentAt, n, "t-com");
      flush();
      return { tokens: toks, state: {} };
    }

    while (i < end) {
      const ch = line[i];
      if (ch === " " || ch === "\t") {
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < end) {
          if (ch === '"' && line[j] === "\\") {
            j += 2;
            continue;
          }
          if (line[j] === ch) {
            j++;
            break;
          }
          j++;
        }
        add(i, Math.min(j, end), "t-str");
        i = j;
        continue;
      }
      if (ch === "[" || ch === "{" || ch === "]" || ch === "}" || ch === "," || ch === ":" || ch === "=") {
        add(i, i + 1, "t-punct");
        i++;
        continue;
      }
      if ((ch === "|" || ch === ">") && mode === "yaml") {
        add(i, i + 1, "t-meta");
        i++;
        continue;
      }
      if ((ch >= "0" && ch <= "9") || (ch === "-" && line[i + 1] >= "0" && line[i + 1] <= "9")) {
        const len = matchNumber(line, i);
        if (len > 0) {
          add(i, i + len, "t-num");
          i += len;
          continue;
        }
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < end && /[A-Za-z0-9_.$-]/.test(line[j])) j++;
        const word = line.slice(i, j).toLowerCase();
        if (word === "true" || word === "false" || word === "null" || word === "yes" || word === "no" || word === "on" || word === "off" || word === "~") {
          add(i, j, "t-kw");
        }
        i = j;
        continue;
      }
      if (isPunctCode(line.charCodeAt(i))) {
        add(i, i + 1, "t-punct");
        i++;
        continue;
      }
      i++;
    }
    if (commentAt >= 0) add(commentAt, n, "t-com");
    flush();
    return { tokens: toks, state: {} };
  }

  // ------------------------------------------------------------- dispatcher

  function scanLine(line, cfg, state, wantTokens) {
    switch (cfg.mode) {
      case "json":
        return scanJson(line, cfg, state, wantTokens);
      case "css":
        return scanCss(line, cfg, state, wantTokens);
      case "html":
        return scanHtml(line, cfg, state, wantTokens);
      case "md":
        return scanMd(line, cfg, state, wantTokens);
      case "config":
        return scanConfig(line, cfg, state, wantTokens);
      case "plain":
        return { tokens: wantTokens ? [{ f: 0, t: line.length, c: null }] : null, state: {} };
      default:
        return scanGeneric(line, cfg, state, wantTokens);
    }
  }

  function renderTokens(line, tokens) {
    if (!tokens || !tokens.length) return esc(line);
    let html = "";
    for (const token of tokens) {
      const text = line.slice(token.f, token.t);
      if (!text) continue;
      html += token.c ? '<span class="' + token.c + '">' + esc(text) + "</span>" : esc(text);
    }
    return html;
  }

  // ------------------------------------------------------------ public API

  function highlightLinesStateful(lines, language) {
    const list = Array.isArray(lines) ? lines : String(lines == null ? "" : lines).split("\n");
    const cfg = langOf(language);
    const html = new Array(list.length);
    const states = new Array(list.length);
    let state = {};
    for (let i = 0; i < list.length; i++) {
      const line = String(list[i] == null ? "" : list[i]);
      states[i] = state;
      const result = scanLine(line, cfg, state, true);
      html[i] = renderTokens(line, result.tokens);
      state = result.state;
    }
    return { html, states };
  }

  function highlightLines(lines, language) {
    return highlightLinesStateful(lines, language).html;
  }

  function highlight(text, language) {
    const source = String(text == null ? "" : text);
    return highlightLines(source.split("\n"), language).join("\n");
  }

  function lexStates(lines, language) {
    const list = Array.isArray(lines) ? lines : String(lines == null ? "" : lines).split("\n");
    const cfg = langOf(language);
    const states = new Array(list.length);
    let state = {};
    for (let i = 0; i < list.length; i++) {
      states[i] = state;
      state = scanLine(String(list[i] == null ? "" : list[i]), cfg, state, false).state;
    }
    return states;
  }

  const OPEN_BRACKETS = { "(": ")", "[": "]", "{": "}" };
  const CLOSE_BRACKETS = { ")": "(", "]": "[", "}": "{" };
  const EXCLUDED_TOKEN_CLASSES = { "t-str": true, "t-com": true };

  function bracketCandidate(lines, line, col) {
    const text = lines[line] || "";
    for (const candidate of [col, col - 1]) {
      if (candidate < 0 || candidate >= text.length) continue;
      const ch = text[candidate];
      if (OPEN_BRACKETS[ch] || CLOSE_BRACKETS[ch]) return { line, col: candidate };
    }
    return null;
  }

  /**
   * Match the bracket adjacent to (line, col) — 0-based line and column.
   * Brackets inside strings/comments do not count (token masks are used).
   * `states` is the array returned by highlightLinesStateful/lexStates; when
   * omitted the file is lexed first.
   */
  function matchBracket(lines, states, language, line, col) {
    const list = Array.isArray(lines) ? lines : String(lines == null ? "" : lines).split("\n");
    if (!list.length) return null;
    const li = Math.max(0, Math.min(list.length - 1, line | 0));
    const ci = Math.max(0, col | 0);
    const candidate = bracketCandidate(list, li, ci);
    if (!candidate) return null;
    const cfg = langOf(language);

    let fallbackStates = null;
    const statesFor = (index) => {
      if (Array.isArray(states) && states.length > index) return states[index] || {};
      if (!fallbackStates) fallbackStates = lexStates(list, language);
      return fallbackStates[index] || {};
    };
    const masks = new Map();
    const maskFor = (index) => {
      if (masks.has(index)) return masks.get(index);
      const text = list[index] || "";
      const mask = new Uint8Array(text.length).fill(1);
      const result = scanLine(text, cfg, statesFor(index), true);
      if (result.tokens) {
        for (const token of result.tokens) {
          if (token.c && EXCLUDED_TOKEN_CLASSES[token.c]) mask.fill(0, token.f, token.t);
        }
      }
      masks.set(index, mask);
      return mask;
    };

    const startChar = list[candidate.line][candidate.col];
    if (maskFor(candidate.line)[candidate.col] !== 1) return null;

    if (OPEN_BRACKETS[startChar]) {
      const needed = [OPEN_BRACKETS[startChar]];
      let l = candidate.line;
      let c = candidate.col + 1;
      while (l < list.length) {
        const text = list[l] || "";
        const mask = maskFor(l);
        for (; c < text.length; c++) {
          const ch = text[c];
          if (OPEN_BRACKETS[ch]) {
            if (mask[c]) needed.push(OPEN_BRACKETS[ch]);
          } else if (CLOSE_BRACKETS[ch]) {
            if (!mask[c]) continue;
            if (ch !== needed[needed.length - 1]) return null;
            needed.pop();
            if (!needed.length) return { line: l, col: c };
          }
        }
        l++;
        c = 0;
      }
      return null;
    }

    const needed = [CLOSE_BRACKETS[startChar]];
    let l = candidate.line;
    let c = candidate.col - 1;
    while (l >= 0) {
      const text = list[l] || "";
      const mask = maskFor(l);
      for (; c >= 0; c--) {
        const ch = text[c];
        if (CLOSE_BRACKETS[ch]) {
          if (mask[c]) needed.push(CLOSE_BRACKETS[ch]);
        } else if (OPEN_BRACKETS[ch]) {
          if (!mask[c]) continue;
          if (ch !== needed[needed.length - 1]) return null;
          needed.pop();
          if (!needed.length) return { line: l, col: c };
        }
      }
      l--;
      if (l >= 0) c = (list[l] || "").length - 1;
    }
    return null;
  }

  // ------------------------------------------------------------------ export

  IDE.highlight = highlight;
  IDE.highlightLines = highlightLines;
  IDE.highlightLinesStateful = highlightLinesStateful;
  IDE.lexStates = lexStates;
  IDE.matchBracket = matchBracket;
  IDE.detectLanguage = detectLanguage;
  IDE.languageInfo = languageInfo;
  IDE.resolveLanguage = resolveLang;
  IDE.tokenClasses = TOKEN_CLASSES.slice();
  IDE.languages = Object.keys(LANG);
})();
