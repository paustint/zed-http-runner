//! Headless stand-in for the parts of Zed this extension relies on.
//!
//! 1. Loads the grammar `.wasm` through tree-sitter's wasmtime-backed
//!    `WasmStore`, the same way Zed (and its `zed-extension` packaging CLI)
//!    loads extension grammars.
//! 2. Compiles every `*.scm` query in the language directory against it, as
//!    `zed-extension` does before publishing.
//! 3. For each sample file, reports ERROR/MISSING nodes and emulates what Zed
//!    derives from the queries:
//!      - highlights: captures are applied in iteration order and the last
//!        one covering a byte wins (Zed's `BufferChunks` highlight stack);
//!        captures starting with `_` have no theme style and are skipped;
//!      - runnables: one entry per match, `@run` gives the gutter row, every
//!        other capture becomes a `ZED_CUSTOM_<name>` value, `#set! tag`
//!        gives the tags (crates/language/src/runnable.rs);
//!      - injections: content range plus `injection.language`;
//!      - outline items.
//!
//! Usage: zed-query-check --wasm FILE --lang-dir DIR [--json] [--allow-errors] SAMPLE...

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::{json, Value};
use streaming_iterator::StreamingIterator;
use tree_sitter::{wasmtime, Language, Node, Parser, Query, QueryCursor, Tree, WasmStore};

struct Args {
    wasm: PathBuf,
    lang_dir: PathBuf,
    json: bool,
    allow_errors: bool,
    samples: Vec<PathBuf>,
}

fn parse_args() -> Result<Args, String> {
    let mut wasm = None;
    let mut lang_dir = None;
    let mut json = false;
    let mut allow_errors = false;
    let mut samples = Vec::new();
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--wasm" => wasm = it.next().map(PathBuf::from),
            "--lang-dir" => lang_dir = it.next().map(PathBuf::from),
            "--json" => json = true,
            "--allow-errors" => allow_errors = true,
            _ if arg.starts_with("--") => return Err(format!("unknown flag {arg}")),
            _ => samples.push(PathBuf::from(arg)),
        }
    }
    Ok(Args {
        wasm: wasm.ok_or("--wasm is required")?,
        lang_dir: lang_dir.ok_or("--lang-dir is required")?,
        json,
        allow_errors,
        samples,
    })
}

fn grammar_name_from_config(lang_dir: &Path) -> Result<String, String> {
    let config = fs::read_to_string(lang_dir.join("config.toml"))
        .map_err(|e| format!("reading config.toml: {e}"))?;
    for line in config.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("grammar") {
            let rest = rest.trim_start();
            if let Some(value) = rest.strip_prefix('=') {
                return Ok(value.trim().trim_matches('"').to_string());
            }
        }
    }
    Err("config.toml has no `grammar = ...` line".into())
}

fn load_queries(language: &Language, lang_dir: &Path) -> Result<BTreeMap<String, Query>, String> {
    let mut queries = BTreeMap::new();
    let mut entries: Vec<_> = fs::read_dir(lang_dir)
        .map_err(|e| format!("reading {}: {e}", lang_dir.display()))?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "scm"))
        .collect();
    entries.sort();
    for path in entries {
        let source = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let query = Query::new(language, &source)
            .map_err(|e| format!("{}: query does not compile: {e}", path.display()))?;
        let stem = path.file_stem().unwrap().to_string_lossy().to_string();
        queries.insert(stem, query);
    }
    Ok(queries)
}

fn point(node_pos: tree_sitter::Point) -> Value {
    json!([node_pos.row, node_pos.column])
}

fn collect_errors(node: Node, source: &[u8], out: &mut Vec<Value>) {
    if node.is_error() || node.is_missing() {
        out.push(json!({
            "kind": if node.is_missing() { "MISSING" } else { "ERROR" },
            "start": point(node.start_position()),
            "end": point(node.end_position()),
            "text": String::from_utf8_lossy(&source[node.byte_range()]).chars().take(80).collect::<String>(),
        }));
    }
    if node.has_error() {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            collect_errors(child, source, out);
        }
    }
}

fn text_of(source: &[u8], range: std::ops::Range<usize>) -> String {
    String::from_utf8_lossy(&source[range]).to_string()
}

fn highlights(query: &Query, tree: &Tree, source: &[u8]) -> Vec<Value> {
    let names = query.capture_names();
    let mut owner: Vec<Option<u32>> = vec![None; source.len()];
    let mut cursor = QueryCursor::new();
    let mut captures = cursor.captures(query, tree.root_node(), source);
    while let Some((mat, index)) = captures.next() {
        let capture = mat.captures()[*index];
        if names[capture.index as usize].starts_with('_') {
            continue;
        }
        for slot in &mut owner[capture.node.byte_range()] {
            *slot = Some(capture.index);
        }
    }
    let mut runs = Vec::new();
    let mut start = 0;
    while start < source.len() {
        let id = owner[start];
        let mut end = start + 1;
        while end < source.len() && owner[end] == id {
            end += 1;
        }
        if let Some(id) = id {
            runs.push(json!({
                "capture": names[id as usize],
                "start": start,
                "end": end,
                "text": text_of(source, start..end),
            }));
        }
        start = end;
    }
    runs
}

fn row_of(source: &[u8], byte: usize) -> usize {
    source[..byte].iter().filter(|&&b| b == b'\n').count()
}

fn runnables(query: &Query, tree: &Tree, source: &[u8]) -> Vec<Value> {
    let names = query.capture_names();
    let mut out = Vec::new();
    let mut cursor = QueryCursor::new();
    let mut matches = cursor.matches(query, tree.root_node(), source);
    while let Some(mat) = matches.next() {
        let mut run_range = None;
        let mut extras = serde_json::Map::new();
        for capture in mat.captures() {
            let name = names[capture.index as usize];
            match name {
                "run" => run_range = Some(capture.node.byte_range()),
                "run_item" => {}
                _ => {
                    extras.insert(name.to_string(), json!(text_of(source, capture.node.byte_range())));
                }
            }
        }
        let Some(run_range) = run_range else { continue };
        let tags: Vec<String> = query
            .property_settings(mat.pattern_index)
            .iter()
            .filter(|p| &*p.key == "tag")
            .filter_map(|p| p.value.as_ref().map(|v| v.to_string()))
            .collect();
        out.push(json!({
            "row": row_of(source, run_range.start),
            "tags": tags,
            "captures": extras,
        }));
    }
    out
}

fn injections(query: &Query, tree: &Tree, source: &[u8]) -> Vec<Value> {
    let names = query.capture_names();
    let mut out = Vec::new();
    let mut cursor = QueryCursor::new();
    let mut matches = cursor.matches(query, tree.root_node(), source);
    while let Some(mat) = matches.next() {
        let mut language = query
            .property_settings(mat.pattern_index)
            .iter()
            .find(|p| &*p.key == "injection.language")
            .and_then(|p| p.value.as_ref().map(|v| v.to_string()));
        let mut content = None;
        for capture in mat.captures() {
            match names[capture.index as usize] {
                "injection.language" | "language" => {
                    language = Some(text_of(source, capture.node.byte_range()))
                }
                "injection.content" | "content" => content = Some(capture.node.byte_range()),
                _ => {}
            }
        }
        if let (Some(language), Some(content)) = (language, content) {
            out.push(json!({
                "language": language,
                "row": row_of(source, content.start),
                "text": text_of(source, content),
            }));
        }
    }
    out
}

fn outline(query: &Query, tree: &Tree, source: &[u8]) -> Vec<Value> {
    let names = query.capture_names();
    let mut out = Vec::new();
    let mut cursor = QueryCursor::new();
    let mut matches = cursor.matches(query, tree.root_node(), source);
    while let Some(mat) = matches.next() {
        let mut item = None;
        let mut parts = Vec::new();
        for capture in mat.captures() {
            match names[capture.index as usize] {
                "item" => item = Some(capture.node.byte_range()),
                "name" | "context" => parts.push(text_of(source, capture.node.byte_range())),
                _ => {}
            }
        }
        if let Some(item) = item {
            out.push(json!({ "row": row_of(source, item.start), "label": parts.join(" ") }));
        }
    }
    out
}

fn run() -> Result<bool, String> {
    let args = parse_args()?;
    let grammar_name = grammar_name_from_config(&args.lang_dir)?;
    let wasm_bytes = fs::read(&args.wasm).map_err(|e| format!("reading {}: {e}", args.wasm.display()))?;

    let engine = wasmtime::Engine::default();
    let mut store = WasmStore::new(&engine).map_err(|e| format!("creating wasm store: {e:?}"))?;
    let language = store
        .load_language(&grammar_name, &wasm_bytes)
        .map_err(|e| format!("loading grammar `{grammar_name}` from wasm: {e:?}"))?;
    let queries = load_queries(&language, &args.lang_dir)?;

    let mut parser = Parser::new();
    parser.set_wasm_store(store).map_err(|e| format!("{e:?}"))?;
    parser.set_language(&language).map_err(|e| format!("{e:?}"))?;

    let mut ok = true;
    let mut reports = Vec::new();
    for sample in &args.samples {
        let source = fs::read(sample).map_err(|e| format!("{}: {e}", sample.display()))?;
        let tree = parser.parse(&source, None).ok_or("parse failed")?;
        let mut errors = Vec::new();
        collect_errors(tree.root_node(), &source, &mut errors);
        if !errors.is_empty() && !args.allow_errors {
            ok = false;
        }
        let mut report = serde_json::Map::new();
        report.insert("file".into(), json!(sample.display().to_string()));
        report.insert("errors".into(), json!(errors));
        if let Some(q) = queries.get("highlights") {
            report.insert("highlights".into(), json!(highlights(q, &tree, &source)));
        }
        if let Some(q) = queries.get("runnables") {
            report.insert("runnables".into(), json!(runnables(q, &tree, &source)));
        }
        if let Some(q) = queries.get("injections") {
            report.insert("injections".into(), json!(injections(q, &tree, &source)));
        }
        if let Some(q) = queries.get("outline") {
            report.insert("outline".into(), json!(outline(q, &tree, &source)));
        }
        reports.push(Value::Object(report));
    }

    let summary = json!({
        "grammar": grammar_name,
        "abi_version": language.abi_version(),
        "queries": queries.keys().collect::<Vec<_>>(),
        "samples": reports,
    });
    if args.json {
        println!("{}", serde_json::to_string_pretty(&summary).unwrap());
    } else {
        println!(
            "grammar `{grammar_name}` loaded from wasm (ABI {}); queries compiled: {}",
            language.abi_version(),
            queries.keys().cloned().collect::<Vec<_>>().join(", ")
        );
        for report in summary["samples"].as_array().unwrap() {
            let errors = report["errors"].as_array().unwrap();
            println!(
                "{}: {} error node(s), {} runnable(s), {} injection(s)",
                report["file"].as_str().unwrap(),
                errors.len(),
                report["runnables"].as_array().map_or(0, |r| r.len()),
                report["injections"].as_array().map_or(0, |r| r.len()),
            );
            for e in errors {
                println!("  {e}");
            }
        }
    }
    Ok(ok)
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(message) => {
            eprintln!("zed-query-check: {message}");
            ExitCode::from(2)
        }
    }
}
