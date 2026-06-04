/**
     * dbt Framework Resolver
     *
     * Handles dbt project indexing: models, sources, macros, seeds,
     * singular tests, generic/schema tests, and exposures.
     *
     * No new `Language` type is needed — `.sql` (already `sql`) and
     * `.yml`/`.yaml` (already `yaml`) files are already indexed by
     * tree-sitter; this resolver enriches them with dbt-specific
     * nodes through the `extract()` hook.
     *
     * `sql` is a valid Language enum value (defined in src/types.ts LANGUAGES),
     * but at runtime tree-sitter maps `.sql` files to 'sql'. We use 'sql'
     * as the language on all nodes for SQL files and 'yaml' for YAML.
     */

import type { Node, Language } from '../../types';
import {
    FrameworkResolver,
    UnresolvedRef,
    ResolvedRef,
    ResolutionContext,
    FrameworkExtractionResult,
} from '../types';

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const DISPATCH_PREFIXES = [
     'default__',
     'postgres__',
     'bigquery__',
     'fabric__',
     'snowflake__',
     'redshift__',
     'spark__',
];

const JINJA_BUILTINS = new Set<string>([
     'if', 'else', 'elif', 'endif', 'for', 'endfor', 'in',
     'call', 'import', 'from', 'include',
     'is', 'assert',
     'loop', 'recursionlimit',
     'namespace',
]);

const SQL_KEYWORDS: ReadonlySet<string> = new Set([
     'select', 'from', 'where', 'group', 'by', 'order', 'having',
     'limit', 'offset', 'union', 'all', 'and', 'or', 'not', 'in',
     'between', 'like', 'is', 'null', 'as', 'on', 'join', 'inner',
     'left', 'right', 'full', 'outer', 'cross', 'natural', 'case',
     'when', 'then', 'else', 'end', 'with', 'recursive', 'values',
     'insert', 'into', 'update', 'delete', 'create', 'drop', 'alter',
     'table', 'index', 'view', 'function', 'procedure', 'trigger',
     'begin', 'commit', 'rollback', 'if', 'exists',
]);

/** Strip the first matching adapter dispatch prefix. `default__` → ``. */
function stripDispatchPrefix(name: string): string {
     for (const prefix of DISPATCH_PREFIXES) {
         if (name.startsWith(prefix)) return name.slice(prefix.length);
     }
     return name;
}

/** 1-indexed line for a character offset in `content`. */
function offsetToLine(content: string, offset: number): number {
     return content.slice(0, offset).split('\n').length;
}

/** Whether `word` is a common SQL keyword. */
function isSqlKeyword(word: string): boolean {
     return SQL_KEYWORDS.has(word);
}

// dbt file categories. YAML files get a fine-grained classification.
type DbtFileCategory =
     | 'model'
     | 'macro'
     | 'test-singular'
     | 'seed'
     | 'yaml'
     | 'yaml-sources'
     | 'yaml-seeds'
     | 'yaml-exposures'
     | 'yaml-model-tests'
     | null;

/**
     * Determine which dbt file category a path belongs to.
     *
     * YAML files are classified by top-level keys:
     *  - `sources:`     → 'yaml-sources'
     *  - `seeds:`       → 'yaml-seeds'
     *  - `exposures:`   → 'yaml-exposures'
     *  - `models:`      → 'yaml-model-tests'
     */
function classifyDbtFile(filePath: string, content: string): DbtFileCategory {
     const normalized = filePath.replace(/\\/g, '/');
    const hasRoute = (route: string) => normalized.startsWith(route + '/') || normalized.includes('/' + route + '/');

    if (hasRoute('models') && normalized.endsWith('.sql')) return 'model';
    if (hasRoute('macros') && normalized.endsWith('.sql')) return 'macro';
    if (normalized.startsWith('tests/') || normalized.includes('/tests/')) return 'test-singular';
    if (hasRoute('data-tests') && normalized.endsWith('.sql')) return 'test-singular';
    if (hasRoute('seeds') && normalized.endsWith('.csv')) return 'seed';
    if (/\.(?:yml|yaml)$/.test(normalized)) {
        if (/^sources:(?:\s|$)/m.test(content)) return 'yaml-sources';
        if (/^seeds:(?:\s|$)/m.test(content)) return 'yaml-seeds';
        if (/^exposures:(?:\s|$)/m.test(content)) return 'yaml-exposures';
        if (/^models:(?:\s|$)/m.test(content)) return 'yaml-model-tests';
         return 'yaml';
     }
     return null;
}

// ---------------------------------------------------------------------------
// YAML metadata extraction (Stage 3)
// ---------------------------------------------------------------------------

/** Return type shared by all YAML extractors. */
type YamlParseResult = { nodes: Node[]; references: UnresolvedRef[] };

/**
 * Parse a `sources:` YAML block.
 *
 * Emits:
 *  - A `namespace` node for each source block (`- name: my_source`), spanning
 *    its full line range so explore returns the complete block (Issue 1 & 2).
 *  - A `module` node for each table with `qualifiedName = source.table` for
 *    cross-source disambiguation (Issue 3).
 *  - Table-level `tests:` entries stored in `decorators` on the table node,
 *    enabling "which tables lack Elementary tests" queries (Issue 4).
 *  - `references` edges from source block → each table for graph traversal.
 */
function extractSourcesYaml(content: string, filePath: string): YamlParseResult {
     const nodes: Node[] = [];
     const references: UnresolvedRef[] = [];
     const now = Date.now();

     const sourcesBlockRe = /(?:^|\n)sources:\s*\n([\s\S]*?)(?=\n[^\s\n]|$)/;
     const sourcesMatch = content.match(sourcesBlockRe);
     if (!sourcesMatch) return { nodes, references };

     const sourcesBlock = sourcesMatch[1]!;

     // Detect indentation of source-level entries from the first "- name:" line.
     const firstEntryMatch = /^(\s*)-\s+name:/m.exec(sourcesBlock);
     if (!firstEntryMatch) return { nodes, references };
     const sourceIndent = firstEntryMatch[1]!;

     const blockStartLine = content.slice(0, sourcesMatch.index ?? 0).split('\n').length + 1;
     let lineOffset = blockStartLine;

     // Mutable pointers to the last-opened source/table nodes so we can update endLine in place.
     let currentSourceNode: Node | null = null;
     let currentTableNode: Node | null = null;
     let currentTableTests: string[] = [];
     let inTablesBlock = false;
     let inTableTestsBlock = false;
     let tableTestsIndentLen = -1;
     let inTableColumnsBlock = false;

     const finalizeTable = (endLine: number) => {
         if (currentTableNode) {
             currentTableNode.endLine = endLine;
             if (currentTableTests.length > 0) {
                 currentTableNode.decorators = [...currentTableTests];
             }
         }
         currentTableNode = null;
         currentTableTests = [];
         inTableTestsBlock = false;
         tableTestsIndentLen = -1;
         inTableColumnsBlock = false;
     };

     const finalizeSource = (endLine: number) => {
         finalizeTable(endLine);
         if (currentSourceNode) {
             currentSourceNode.endLine = endLine;
         }
         currentSourceNode = null;
         inTablesBlock = false;
     };

     const lines = sourcesBlock.split('\n');
     for (let i = 0; i < lines.length; i++) {
         const rawLine = lines[i]!;
         lineOffset++;

         // Source-level "- name:" entry (exactly at sourceIndent depth)
         const entryM = /^(\s*)-\s+name:\s*['"]?(\w+)['"]?/.exec(rawLine);
         if (entryM && entryM[1] === sourceIndent) {
             finalizeSource(lineOffset - 1);

             const sourceName = entryM[2]!;
             currentSourceNode = {
                 id: `dbt:source-block:${filePath}:${sourceName}:${now}`,
                 kind: 'namespace' as Node['kind'],
                 name: sourceName,
                 qualifiedName: sourceName,
                 filePath,
                 language: 'yaml' as Language,
                 startLine: lineOffset,
                 endLine: lineOffset, // updated by finalizeSource
                 startColumn: 0,
                 endColumn: 0,
                 updatedAt: now,
             };
             nodes.push(currentSourceNode);
             continue;
         }

         if (!currentSourceNode) continue;

         // "tables:" key inside a source block
         if (/^\s+tables:\s*$/.test(rawLine)) {
             inTablesBlock = true;
             continue;
         }

         if (!inTablesBlock) continue;

         // Table entry "- name: tablename" (deeper than sourceIndent)
         const tableEntryM = /^(\s+)-\s+name:\s*['"]?(\w+)['"]?/.exec(rawLine);
         if (tableEntryM && tableEntryM[1]!.length > sourceIndent.length) {
             finalizeTable(lineOffset - 1);

             const tableName = tableEntryM[2]!;
             const sourceName = currentSourceNode.name;
             const composite = `${sourceName}.${tableName}`;
             const tableNodeId = `dbt:source:${filePath}:${composite}:${now}`;

             currentTableNode = {
                 id: tableNodeId,
                 kind: 'module' as Node['kind'],
                 name: tableName,
                 qualifiedName: composite,
                 filePath,
                 language: 'yaml' as Language,
                 startLine: lineOffset,
                 endLine: lineOffset, // updated by finalizeTable
                 startColumn: 0,
                 endColumn: 0,
                 updatedAt: now,
             };
             nodes.push(currentTableNode);

             references.push({
                 fromNodeId: tableNodeId,
                 referenceName: composite,
                 referenceKind: 'references' as UnresolvedRef['referenceKind'],
                 line: lineOffset,
                 column: 0,
                 filePath,
                 language: 'yaml' as Language,
             });

             // Contains edge: source block → table
             references.push({
                 fromNodeId: currentSourceNode.id,
                 referenceName: composite,
                 referenceKind: 'references' as UnresolvedRef['referenceKind'],
                 line: lineOffset,
                 column: 0,
                 filePath,
                 language: 'yaml' as Language,
             });
             continue;
         }

         if (!currentTableNode) continue;

         // "columns:" key — stops table-level test collection
         if (/^\s+columns:\s*$/.test(rawLine)) {
             inTableColumnsBlock = true;
             inTableTestsBlock = false;
             continue;
         }

         // "tests:" key at the table property level (not inside columns)
         if (!inTableColumnsBlock && /^\s+tests:\s*$/.test(rawLine)) {
             const testsM = /^(\s+)tests:/.exec(rawLine);
             if (testsM) {
                 inTableTestsBlock = true;
                 tableTestsIndentLen = testsM[1]!.length;
             }
             continue;
         }

         // Test entries inside the table-level tests: block
         if (inTableTestsBlock) {
             const testM = /^(\s+)-\s+(?:name:\s*)?['"]?([\w.]+)/.exec(rawLine);
             if (testM && testM[1]!.length > tableTestsIndentLen) {
                 const testName = testM[2]!;
                 if (!['field', 'where', 'warn_if', 'error_if', 'config', 'depends_on'].includes(testName)) {
                     currentTableTests.push(testName);
                 }
             } else if (testM && testM[1]!.length <= tableTestsIndentLen) {
                 inTableTestsBlock = false;
             }
         }
     }

     finalizeSource(lineOffset);

     return { nodes, references };
}

/**
 * Parse a `seeds:` YAML key and emit `module` nodes for each seed name
 * found at the project level.
 */
function extractSeedsYaml(content: string, filePath: string): YamlParseResult {
     const nodes: Node[] = [];
     const references: UnresolvedRef[] = [];
     const now = Date.now();

     const seedsBlockRe = /^seeds:\s*\n([\s\S]*?)(?=^\w|\s*$)/m;
     const seedsMatch = content.match(seedsBlockRe);
     if (!seedsMatch) return { nodes, references };

      const seedsBlock = seedsMatch[1]!;

     const seedNameRe = /^\s{2,}(['"]?)(\w+)\1\s*(?::|\n)/gm;
     let seedMatch: RegExpExecArray | null;
     while ((seedMatch = seedNameRe.exec(seedsBlock)) !== null) {
         const seedName = seedMatch[2]!;
         if (seedName.startsWith('+')) continue;
         if (/^(?:test|models|sources|docs)$/.test(seedName)) continue;

         const line = seedMatch.index + 1;
         const nodeId = `dbt:seedyaml:seed:${filePath}:${seedName}:${now}`;
         nodes.push({
             id: nodeId,
             kind: 'module' as Node['kind'],
             name: seedName,
             qualifiedName: `${filePath}::${seedName}`,
             filePath,
             language: 'yaml' as Language,
             startLine: line,
             endLine: line,
             startColumn: 0,
             endColumn: 0,
             updatedAt: now,
         });
     }

     return { nodes, references };
}

/**
 * Parse `exposures:` YAML and emit `export` nodes.
 *
 *   exposures:
 *       - name: sales_dashboard
 *         type: dashboard
 */
function extractExposuresYaml(content: string, filePath: string): YamlParseResult {
     const nodes: Node[] = [];
     const references: UnresolvedRef[] = [];
     const now = Date.now();

     const exposuresBlockRe = /^exposures:\s*\n([\s\S]*?)(?=^\w|\s*$)/m;
     const exposuresMatch = content.match(exposuresBlockRe);
     if (!exposuresMatch) return { nodes, references };

      const exposuresBlock = exposuresMatch[1]!;

      const exposureEntryRe = /-\s+name:\s*['"]?(\w+)['"]?/g;
      let exposureMatch: RegExpExecArray | null;
      while ((exposureMatch = exposureEntryRe.exec(exposuresBlock)) !== null) {
          const exposureName = exposureMatch[1]!;
          const line = exposuresBlock.slice(0, exposureMatch.index!).split('\n').length + 1;

         const nodeId = `dbt:exposure:${filePath}:${exposureName}:${now}`;
         nodes.push({
             id: nodeId,
             kind: 'export' as Node['kind'],
             name: exposureName,
             qualifiedName: `${filePath}::${exposureName}`,
             filePath,
             language: 'yaml' as Language,
             startLine: line,
             endLine: line,
             startColumn: 0,
             endColumn: 0,
             updatedAt: now,
         });
     }

     return { nodes, references };
}

/**
 * Parse co-located model YAML (e.g. `models/staging/stg_customer.yml`).
 *
 * Emits `component` nodes for each model entry and `constant` nodes for
 * generic tests within `tests:` blocks. Tests reference their model.
 */
function extractModelTestsYaml(content: string, filePath: string): YamlParseResult {
     const nodes: Node[] = [];
     const references: UnresolvedRef[] = [];
     const now = Date.now();

     const modelsBlockRe = /(?:^|\n)models:\s*\n([\s\S]*?)(?=\n[^\s\n]|$)/;
     const modelsMatch = content.match(modelsBlockRe);
     if (!modelsMatch) return { nodes, references };

      const modelsBlock = modelsMatch[1]!;

       // - name: model_name
      const modelEntryRe = /^-\s+name:\s*['"]?(\w+)['"]?\s*\n([\s\S]*?)(?=^-\s+name:|(?![\s\S]))/gm;
      let modelMatch: RegExpExecArray | null;
      while ((modelMatch = modelEntryRe.exec(modelsBlock)) !== null) {
           const modelName = modelMatch[1]!;
          const modelBody = modelMatch[2]!;
          const line = modelsBlock.slice(0, modelMatch.index!).split('\n').length + 1;

         const modelNodeId = `dbt:model-yaml:${filePath}:${modelName}:${now}`;
         nodes.push({
             id: modelNodeId,
             kind: 'component' as Node['kind'],
             name: modelName,
             qualifiedName: `${filePath}::${modelName}`,
             filePath,
             language: 'yaml' as Language,
             startLine: line,
             endLine: line,
             startColumn: 0,
             endColumn: 0,
             updatedAt: now,
         });

         // Extract tests from this model's `tests:` block
         const testBlockRe = /tests:\s*\n([\s\S]*?)(?=-\s+name:|\n\s*\n|(?![\s\S]))/;
         const testMatch = modelBody.match(testBlockRe);
         if (testMatch) {
             const testBlock = testMatch[1]!;
             const testEntryRe = /[-*]\s+(?:name:\s*['"]?(\w+(?:\.\w+)?)['"]?(?::|\n|$)|(\w+(?:\.\w+)?)\s*:)/gm;
             let testEntryMatch: RegExpExecArray | null;
             while ((testEntryMatch = testEntryRe.exec(testBlock)) !== null) {
                 const testName = (testEntryMatch[1] ?? testEntryMatch[2])!;
                 if (/^(?:field|where|warn_if|error_if|error|warn|config|depends_on|package|columns)$/.test(testName)) continue;

                  const testLine = modelBody.slice(0, (testMatch.index ?? 0) + (testEntryMatch.index ?? 0)).split('\n').length + 1;
                 const testNodeId = `dbt:test-yaml:${filePath}:${testName}:${now}`;

                 nodes.push({
                     id: testNodeId,
                     kind: 'constant' as Node['kind'],
                     name: testName,
                     qualifiedName: `${modelName}::tests::${testName}`,
                     filePath,
                     language: 'yaml' as Language,
                     startLine: testLine,
                     endLine: testLine,
                     startColumn: 0,
                     endColumn: 0,
                     updatedAt: now,
                 });

                 references.push({
                     fromNodeId: testNodeId,
                     referenceName: modelName,
                     referenceKind: 'references' as UnresolvedRef['referenceKind'],
                     line: testLine,
                     column: 0,
                     filePath,
                     language: 'yaml' as Language,
                 });
             }
         }
     }

     return { nodes, references };
}

// ---------------------------------------------------------------------------
// ref() / source() extraction (from Stage 2)
// ---------------------------------------------------------------------------

/** Extract {{ ref('name') }} calls from content. */
function extractRefs(content: string, filePath: string, nodeIds: Set<string>): UnresolvedRef[] {
     const refs: UnresolvedRef[] = [];
     const refRe = /\{\{-?\s*ref\(\s*['"](\w+)['"]\s*\)\s*-?\}\}/g;
     let m: RegExpExecArray | null;
     while ((m = refRe.exec(content)) !== null) {
         const modelName = m[1]!;
         if (nodeIds.size > 0) {
             refs.push({
                 fromNodeId: [...nodeIds][0]!,
                 referenceName: modelName,
                 referenceKind: 'references' as UnresolvedRef['referenceKind'],
                 line: offsetToLine(content, m.index),
                 column: m.index,
                 filePath,
                 language: 'yaml' as Language,
             });
         }
     }
     return refs;
}

/** Extract {{ source('schema', 'table') }} calls. Composite key: `schema.table`. */
function extractSources(content: string, filePath: string, nodeIds: Set<string>): UnresolvedRef[] {
     const refs: UnresolvedRef[] = [];
     if (nodeIds.size === 0) return refs;
     const fromNodeId = [...nodeIds][0]!;
     const sourceRe = /\{\{-?\s*source\(\s*['"](\w+)['"]\s*,\s*['"](\w+)['"]\s*\)\s*-?\}\}/g;
     let m: RegExpExecArray | null;
     while ((m = sourceRe.exec(content)) !== null) {
         const schemaName = m[1]!;
         const tableName = m[2]!;
         const composite = `${schemaName}.${tableName}`;
         refs.push({
             fromNodeId,
             referenceName: composite,
             referenceKind: 'references' as UnresolvedRef['referenceKind'],
             line: offsetToLine(content, m.index),
             column: m.index,
             filePath,
             language: 'yaml' as Language,
         });
     }
     return refs;
}

// ---------------------------------------------------------------------------
// Macro call extraction (from Stage 2)
// ---------------------------------------------------------------------------

/** Extract macro invocations — identifier + ( not preceded by a builtin. */
function extractMacroCalls(content: string): UnresolvedRef[] {
     const macroCalls: UnresolvedRef[] = [];
     const callRe = /\b(\w+)\s*\(/g;
     let m: RegExpExecArray | null;
     while ((m = callRe.exec(content)) !== null) {
         const name = m[1]!;
         if (JINJA_BUILTINS.has(name)) continue;
         if (isSqlKeyword(name)) continue;
         if (name.length < 3) continue;
         if (/^[a-z]+$/.test(name)) continue;

         macroCalls.push({
             fromNodeId: `dbt:macro-call:line:${offsetToLine(content, m.index)}`,
             referenceName: name,
             referenceKind: 'calls' as UnresolvedRef['referenceKind'],
             line: offsetToLine(content, m.index),
             column: m.index,
             filePath: '',
             language: 'yaml' as Language,
         });
     }
     return macroCalls;
}

// ---------------------------------------------------------------------------
// dbtResolver
// ---------------------------------------------------------------------------

export const dbtResolver: FrameworkResolver = {
     name: 'dbt',
     languages: ['sql', 'yaml'],

     detect(context: ResolutionContext): boolean {
         const files = context.getAllFiles();
         return files.some(
             (f) => f === 'dbt_project.yml' || f === 'dbt_project.yaml' ||
                    f.endsWith('/dbt_project.yml') || f.endsWith('/dbt_project.yaml')
         );
     },

      resolve(
            ref: UnresolvedRef,
            context: ResolutionContext,
       ): ResolvedRef | null {
          const targetName = ref.referenceName;

          // Pattern 1: ref('model_name') — simple name → component node
          if (ref.referenceKind === 'references' && !targetName.includes('.')) {
              const candidates = context.getNodesByName(targetName);
              const match = candidates.find((n) => n.name === targetName && n.kind === 'component');
              if (match) return { original: ref, targetNodeId: match.id, confidence: 0.95, resolvedBy: 'exact-match' };
          }

          // Pattern 2: source('schema', 'table') — composite key 'schema.table' → module node.
          // Match by qualifiedName first to avoid cross-source ambiguity (Issue 3).
          if (ref.referenceKind === 'references' && targetName.includes('.')) {
              const candidates = context.getNodesByKind('module');
              const match =
                  candidates.find((n) => n.qualifiedName === targetName) ??
                  candidates.find((n) => n.name === targetName.split('.')[1]);
              if (match) return { original: ref, targetNodeId: match.id, confidence: 0.95, resolvedBy: 'exact-match' };
          }

          // Pattern 2b: source block node lookup — 'sourceName' → namespace node
          if (ref.referenceKind === 'references' && !targetName.includes('.')) {
              const candidates = context.getNodesByKind('namespace');
              const match = candidates.find((n) => n.name === targetName && n.qualifiedName === targetName);
              if (match) return { original: ref, targetNodeId: match.id, confidence: 0.9, resolvedBy: 'exact-match' };
          }

          // Pattern 3: macro call 'name' — function node
          if (ref.referenceKind === 'calls') {
              const candidates = context.getNodesByName(targetName);
              const match = candidates.find((n) => n.name === targetName && n.kind === 'function');
              if (match) return { original: ref, targetNodeId: match.id, confidence: 0.95, resolvedBy: 'exact-match' };
          }

          return null;
       },

     extract(filePath: string, content: string): FrameworkExtractionResult {
         const nodes: Node[] = [];
         const references: UnresolvedRef[] = [];
         const now = Date.now();

         const classification = classifyDbtFile(filePath, content);

         if (classification === 'yaml' || classification === null) {
             return { nodes, references };
         }

         // Early return for empty content (prevents creating a node from empty content)
         if (content.trim() === '') {
             return { nodes, references };
         }

         const stem = filePath.split(/[/\\]/).pop()!;

         // ---- seeds (CSV) ----
         if (classification === 'seed') {
             const name = stem.replace(/\.csv$/, '');
             nodes.push({
                 id: `dbt:seed:${filePath}:${now}`,
                 kind: 'module' as Node['kind'],
                 name,
                 qualifiedName: `${filePath}::${name}`,
                 filePath,
                 language: 'yaml' as Language,
                 startLine: 1,
                 endLine: 1,
                 startColumn: 0,
                 endColumn: 0,
                 updatedAt: now,
             });
             return { nodes, references };
         }

         // ---- sources YAML ----
         if (classification === 'yaml-sources') {
             const result = extractSourcesYaml(content, filePath);
             nodes.push(...result.nodes);
             references.push(...result.references);
             return { nodes, references };
         }

         // ---- seeds YAML ----
         if (classification === 'yaml-seeds') {
             const result = extractSeedsYaml(content, filePath);
             nodes.push(...result.nodes);
             references.push(...result.references);
             return { nodes, references };
         }

         // ---- exposures YAML ----
         if (classification === 'yaml-exposures') {
             const result = extractExposuresYaml(content, filePath);
             nodes.push(...result.nodes);
             references.push(...result.references);
             return { nodes, references };
         }

         // ---- model tests YAML ----
         if (classification === 'yaml-model-tests') {
             const result = extractModelTestsYaml(content, filePath);
             nodes.push(...result.nodes);
             references.push(...result.references);
             return { nodes, references };
         }

         // ---- macros ----
         if (classification === 'macro') {
             const macroMatches = [...content.matchAll(/\{%-?\s*macro\s+(\w+)\s*\(/g)];
             const seen = new Set<string>();
             const nodeIds = new Set<string>();

             for (const m of macroMatches) {
                 const base = stripDispatchPrefix(m[1]!);
                 if (seen.has(base)) continue;
                 seen.add(base);
                 const line = offsetToLine(content, m.index);
                 const nodeId = `dbt:macro:${filePath}:${base}:${now}`;
                 nodeIds.add(nodeId);
                 nodes.push({
                     id: nodeId,
                     kind: 'function' as Node['kind'],
                     name: base,
                     qualifiedName: `${filePath}::${base}`,
                     filePath,
                     language: 'yaml' as Language,
                     startLine: line,
                     endLine: line,
                     startColumn: 0,
                     endColumn: m[0].length,
                     updatedAt: now,
                 });
             }

             // Fallback: single stub node when no macro def is found
             if (macroMatches.length === 0) {
                 const base = stem
                     .replace(/\.(?:sql|sql\.jinja|jinja)$/, '')
                     .replace(/\.\w+$/, '');
                 const nodeId = `dbt:macro:${filePath}:${base}:${now}`;
                 nodeIds.add(nodeId);
                 nodes.push({
                     id: nodeId,
                     kind: 'function' as Node['kind'],
                     name: base,
                     qualifiedName: `${filePath}::${base}`,
                     filePath,
                     language: 'yaml' as Language,
                     startLine: 1,
                     endLine: 1,
                     startColumn: 0,
                     endColumn: 0,
                     updatedAt: now,
                 });
             }

             references.push(
                 ...extractRefs(content, filePath, nodeIds),
                 ...extractSources(content, filePath, nodeIds),
             );

              const calls = extractMacroCalls(content);
              for (const call of calls) {
                  references.push(call);
               }

             return { nodes, references };
         }

         // ---- model or test-singular ----
         const name = stem
             .replace(/\.(?:sql|sql\.jinja|jinja)$/, '')
             .replace(/\.\w+$/, '');
         const kind: Node['kind'] =
             classification === 'model' ? 'component' : 'function';
         const line = offsetToLine(content, 0);
         const nodeId = `dbt:${kind}:${filePath}:${name}:${now}`;

         nodes.push({
             id: nodeId,
             kind,
             name,
             qualifiedName: `${filePath}::${name}`,
             filePath,
             language: 'yaml' as Language,
             startLine: line,
             endLine: line,
             startColumn: 0,
             endColumn: 0,
             updatedAt: now,
         });

         const modelNodes = new Set<string>([nodeId]);
         references.push(
             ...extractRefs(content, filePath, modelNodes),
             ...extractSources(content, filePath, modelNodes),
         );

         return { nodes, references };
     },
};
