#!/usr/bin/env node
/**
 * Fail the build when code that runs under `turbo run test` reads an environment variable turbo
 * will not pass to it.
 *
 * Why this exists (#285). `pnpm test` is `turbo run test`, and turbo runs tasks in strict
 * environment mode: only variables declared for the task reach the child process. The
 * `integration-toolkit` CI job set `TIMESCALE_TOOLKIT_IMAGE`, `turbo.json` did not declare it, and
 * every suite that needs it saw `undefined` and self-skipped. The job stayed green while running
 * zero toolkit tests. Nothing errors in that state, so the only control is a mechanical one.
 *
 * How. Every JS/TS source under `packages/` (tests, helpers, vitest configs and library code — all
 * of it can run inside the `test` task) is parsed with the TypeScript compiler, so comments and
 * strings never count and every access form is seen: `process.env.X`, `process.env?.X`,
 * `process.env['X']` and `const { X } = process.env`. Each name must be declared for turbo's
 * `test` task, using turbo's own include/exclude semantics (`*` wildcards, `!` exclusions).
 *
 * Anything the guard cannot verify fails rather than passes: a computed `process.env[name]`, a
 * rest binding `const { ...rest } = process.env`, or zero files scanned. A guard for a silent
 * failure must not itself fail silently.
 */
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo']);

/** Strip wrappers that do not change which object an expression denotes. */
function isWrapper(node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

/** Climb from `node` through wrappers whose inner expression it is. */
function outermost(node) {
  let n = node;
  while (n.parent && isWrapper(n.parent) && n.parent.expression === n) n = n.parent;
  return n;
}

/** Strip wrappers downward: `(process)`, `process!`, `process as X`. */
function unwrap(node) {
  let n = node;
  while (isWrapper(n)) n = n.expression;
  return n;
}

/** `process`, `globalThis.process` or `global.process`, however wrapped. */
function isProcess(node) {
  const n = unwrap(node);
  if (ts.isIdentifier(n)) return n.text === 'process';
  return (
    ts.isPropertyAccessExpression(n) &&
    n.name.text === 'process' &&
    ts.isIdentifier(unwrap(n.expression)) &&
    (unwrap(n.expression).text === 'globalThis' || unwrap(n.expression).text === 'global')
  );
}

/** The environment object: `process.env`, `process?.env`, `process['env']`, `(process).env`. */
function isProcessEnv(node) {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === 'env' && isProcess(node.expression);
  }
  if (ts.isElementAccessExpression(node)) {
    const arg = node.argumentExpression;
    return ts.isStringLiteralLike(arg) && arg.text === 'env' && isProcess(node.expression);
  }
  return false;
}

const PROCESS_MODULES = new Set(['process', 'node:process']);

/** Does a binding pattern / object literal pull `env` (or everything, via rest) out of process? */
function takesEnv(elements) {
  return elements.some((el) => {
    if (el.dotDotDotToken || ts.isSpreadAssignment(el)) return true;
    const key = el.propertyName ?? el.name;
    return !key || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key)) || key.text === 'env';
  });
}

/** Ways to reach the environment that are not a `process.env` expression at all. */
function isOtherEnvEntry(node) {
  // import { env } from 'node:process'; import * as p from 'process'; import p from 'process'.
  // A default import bound to the name `process` is fine: its `.env` reads are classified above.
  if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
    if (!PROCESS_MODULES.has(node.moduleSpecifier.text)) return false;
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.name && clause.name.text !== 'process') return true;
    const bindings = clause.namedBindings;
    if (!bindings) return false;
    if (ts.isNamespaceImport(bindings)) return true;
    return bindings.elements.some((el) => (el.propertyName ?? el.name).text === 'env');
  }
  // require('node:process') — any use other than an immediate `.prop` the classifier can see.
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    PROCESS_MODULES.has(node.arguments[0].text)
  ) {
    return true;
  }
  // const { env } = process / const { env: { X } } = process / const { ...p } = process
  if (ts.isVariableDeclaration(node) && node.initializer && isProcess(node.initializer)) {
    return ts.isObjectBindingPattern(node.name) && takesEnv(node.name.elements);
  }
  // ({ env } = process)
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isObjectLiteralExpression(node.left) &&
    isProcess(node.right) &&
    takesEnv(node.left.properties)
  );
}

/** A plain write (`x = v`) or a delete reads nothing from the inherited environment. */
function isWriteOnly(access) {
  const n = outermost(access);
  const p = n.parent;
  if (ts.isDeleteExpression(p)) return true;
  return (
    ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}

const literalKey = (key) =>
  key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) ? key.text : undefined;

/**
 * Classify every use of `process.env` by its context. A named read is recorded; a plain write or
 * delete reads nothing and is allowed, as is a spread copy (`{ ...process.env }`, the usual way to
 * hand the environment to a child process). Anything else — a computed key, a rest binding, an
 * alias, passing the object to a function (`Reflect.get(process.env, k)`), destructuring
 * `process` itself, importing from `node:process` — cannot be verified and is reported, so the
 * guard fails closed rather than open.
 *
 * Known limits, all deliberate. This is a syntax check, not data-flow analysis:
 *   - a spread copy that is later indexed (`const e = { ...process.env }; e.X`) is not followed;
 *   - write targets other than `x = v` and `delete` (`[process.env.X] = v`, `for (process.env.X of
 *     v)`) count as reads, and a parameter that shadows `process` is treated as the real one.
 * The last two err towards failing, which costs a declaration, never a silently skipped suite.
 *
 * @param {string} source
 * @param {string} [fileName]
 * @returns {{ names: Set<string>, unverifiable: string[] }}
 */
export function envReads(source, fileName = 'file.ts') {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const names = new Set();
  const unverifiable = [];
  const flag = (node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    unverifiable.push(`line ${line + 1}: ${node.getText(sf)}`);
  };
  const addKey = (key, node) => {
    const name = literalKey(key);
    if (name === undefined) flag(node);
    else names.add(name);
  };

  const classify = (env) => {
    const e = outermost(env);
    const p = e.parent;

    if (isWriteOnly(e)) return; // process.env = saved — replaces it, reads nothing

    if (ts.isPropertyAccessExpression(p) && p.expression === e) {
      if (!isWriteOnly(p)) names.add(p.name.text);
      return;
    }
    if (ts.isElementAccessExpression(p) && p.expression === e) {
      if (isWriteOnly(p)) return;
      if (ts.isStringLiteralLike(p.argumentExpression)) names.add(p.argumentExpression.text);
      else flag(p);
      return;
    }
    if (ts.isVariableDeclaration(p) && p.initializer === e && ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements) {
        if (el.dotDotDotToken) flag(el);
        else addKey(el.propertyName ?? el.name, el);
      }
      return;
    }
    if (
      ts.isBinaryExpression(p) &&
      p.right === e &&
      p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(p.left)
    ) {
      for (const prop of p.left.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) names.add(prop.name.text);
        else if (ts.isPropertyAssignment(prop)) addKey(prop.name, prop);
        else flag(prop);
      }
      // The assignment evaluates to process.env itself; if that value is used, it is an alias.
      if (!ts.isExpressionStatement(outermost(p).parent)) flag(p);
      return;
    }
    if (ts.isSpreadAssignment(p) && p.expression === e) return; // { ...process.env } copies
    flag(e);
  };

  const visit = (node) => {
    if (isProcessEnv(node)) classify(node);
    else if (isOtherEnvEntry(node)) flag(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { names, unverifiable };
}

function toRegExp(pattern) {
  const body = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${body}$`);
}

/** Turbo semantics within one list: included by a positive pattern and not excluded by a `!` one. */
function listAllows(list, name) {
  const patterns = (list ?? []).filter((p) => typeof p === 'string');
  const included = patterns.some((p) => !p.startsWith('!') && toRegExp(p).test(name));
  const excluded = patterns.some((p) => p.startsWith('!') && toRegExp(p.slice(1)).test(name));
  return included && !excluded;
}

/** Would turbo pass `name` to the `test` task? */
export function isDeclaredForTest(turbo, name) {
  const task = turbo?.tasks?.test ?? {};
  return [turbo?.globalEnv, turbo?.globalPassThroughEnv, task.env, task.passThroughEnv].some((l) =>
    listAllows(l, name),
  );
}

/**
 * @param {object} turbo parsed turbo.json
 * @param {Array<{file: string, source: string}>} files
 * @returns {{ undeclared: Array<{name: string, files: string[]}>, unverifiable: string[] }}
 */
export function findUndeclared(turbo, files) {
  const missing = new Map();
  const unverifiable = [];
  for (const { file, source } of files) {
    const reads = envReads(source, file);
    unverifiable.push(...reads.unverifiable.map((w) => `${file} ${w}`));
    for (const name of reads.names) {
      if (isDeclaredForTest(turbo, name)) continue;
      if (!missing.has(name)) missing.set(name, []);
      missing.get(name).push(file);
    }
  }
  const undeclared = [...missing]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, where]) => ({ name, files: where.sort() }));
  return { undeclared, unverifiable: unverifiable.sort() };
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (SOURCE.test(entry)) out.push(full);
  }
  return out;
}

/** Run the check against a repo root. Returns the process exit code. */
export function run(root, log = console.log, error = console.error) {
  const turbo = JSON.parse(readFileSync(join(root, 'turbo.json'), 'utf8'));
  const files = walk(join(root, 'packages')).map((file) => ({
    file: relative(root, file),
    source: readFileSync(file, 'utf8'),
  }));
  if (files.length === 0) {
    error('check-turbo-env: found no source files under packages/ — refusing to pass vacuously.');
    return 1;
  }
  const { undeclared, unverifiable } = findUndeclared(turbo, files);
  if (undeclared.length === 0 && unverifiable.length === 0) {
    log(
      `check-turbo-env: ${files.length} files, every env read is declared for turbo's test task.`,
    );
    return 0;
  }
  for (const { name, files: where } of undeclared) {
    error(`check-turbo-env: ${name} is read but turbo will not pass it to the test task`);
    error(`  read in ${where.join(', ')}`);
  }
  for (const u of unverifiable) error(`check-turbo-env: cannot verify a computed env read: ${u}`);
  error('Declare the name in tasks.test.env in turbo.json, or use a literal name.');
  return 1;
}

const self = realpathSync(fileURLToPath(import.meta.url));
let invoked = '';
try {
  invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
} catch {
  invoked = '';
}
if (invoked === self) process.exit(run(join(dirname(self), '..')));
