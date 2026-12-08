import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsconfigPath = path.join(root, 'tsconfig.runtime.json');
const partsDir = path.join(root, 'dist', 'runtime-parts');
const outFile = path.join(root, 'dist', 'runtime.bundle.js');
const tscBin = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const TOPOLOGICAL_FILES = [
  'dom.js',
  'source-map.js',
  'tracker.js',
  'controls.js',
  'layout.js',
  'overlay.js',
  'index.js',
];

function collectBindingNames(name, out) {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const elem of name.elements) {
      if (ts.isBindingElement(elem)) {
        collectBindingNames(elem.name, out);
      }
    }
  }
}

/**
 * Uses TypeScript's JS parser to cleanly strip top-level ES module syntax
 * (`import ... from './...'`, `export { ... }`, and `export ` modifiers)
 * without touching string/template literals or comments, while verifying
 * there are zero top-level symbol collisions across bundled modules.
 */
function stripModuleSyntax(fileName, code, declaredSymbols) {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const removals = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (stmt.importClause) {
        if (stmt.importClause.name) {
          throw new Error(`Unsupported default import in ${fileName}: ${stmt.getText(sf)}`);
        }
        const named = stmt.importClause.namedBindings;
        if (named) {
          if (ts.isNamespaceImport(named)) {
            throw new Error(`Unsupported namespace import in ${fileName}: ${stmt.getText(sf)}`);
          }
          if (ts.isNamedImports(named)) {
            for (const spec of named.elements) {
              if (spec.propertyName) {
                throw new Error(`Unsupported aliased import in ${fileName}: ${spec.getText(sf)}`);
              }
            }
          }
        }
      }
      removals.push([stmt.getFullStart(), stmt.getEnd()]);
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.moduleSpecifier) {
        throw new Error(`Unsupported re-export in ${fileName}: ${stmt.getText(sf)}`);
      }
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.propertyName) {
            throw new Error(`Unsupported aliased export in ${fileName}: ${spec.getText(sf)}`);
          }
        }
      }
      removals.push([stmt.getFullStart(), stmt.getEnd()]);
      continue;
    }

    if (ts.isExportAssignment(stmt)) {
      throw new Error(`Unsupported export default in ${fileName}: ${stmt.getText(sf)}`);
    }

    const names = [];
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      names.push(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      names.push(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, names);
      }
    }
    for (const sym of names) {
      if (declaredSymbols.has(sym)) {
        throw new Error(
          `Duplicate top-level symbol "${sym}" in ${fileName} (already declared in ${declaredSymbols.get(sym)})`,
        );
      }
      declaredSymbols.set(sym, fileName);
    }

    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    if (modifiers) {
      for (const mod of modifiers) {
        if (mod.kind === ts.SyntaxKind.ExportKeyword) {
          let end = mod.getEnd();
          while (end < code.length && (code[end] === ' ' || code[end] === '\t')) {
            end += 1;
          }
          removals.push([mod.getStart(sf), end]);
        }
      }
    }
  }

  removals.sort((a, b) => a[0] - b[0]);
  let result = '';
  let cursor = 0;
  for (const [start, end] of removals) {
    if (start > cursor) {
      result += code.slice(cursor, start);
    }
    if (end > cursor) {
      cursor = end;
    }
  }
  result += code.slice(cursor);
  return result.trim();
}

function buildRuntimeBundle() {
  if (!fs.existsSync(tscBin)) {
    throw new Error(`TypeScript compiler not found at ${tscBin}. Run npm install first.`);
  }

  fs.rmSync(partsDir, { recursive: true, force: true });

  try {
    execFileSync(process.execPath, [tscBin, '-p', tsconfigPath], {
      cwd: root,
      stdio: 'inherit',
    });

    const declaredSymbols = new Map();
    const chunks = [];
    for (const fileName of TOPOLOGICAL_FILES) {
      const fullPath = path.join(partsDir, fileName);
      if (!fs.existsSync(fullPath)) {
        throw new Error(`Expected compiled runtime part missing: ${fullPath}`);
      }
      const raw = fs.readFileSync(fullPath, 'utf8');
      const stripped = stripModuleSyntax(fileName, raw, declaredSymbols);
      chunks.push(`// --- ${fileName} ---\n${stripped}`);
    }

    const bundle = `(() => {\n'use strict';\n\n${chunks.join('\n\n')}\n})();\n`;

    // Syntax validation via Function constructor (also proves zero leftover import/export syntax)
    try {
      new Function(bundle);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Runtime bundle syntax validation failed: ${message}`);
    }

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, bundle, 'utf8');

    const bytes = Buffer.byteLength(bundle, 'utf8');
    console.error(
      `Built dist/runtime.bundle.js (${bytes.toLocaleString()} bytes, ${TOPOLOGICAL_FILES.length} modules, ${declaredSymbols.size} top-level symbols, syntax verified)`,
    );
  } finally {
    fs.rmSync(partsDir, { recursive: true, force: true });
  }
}

buildRuntimeBundle();
