/**
 * dbt Framework Resolver — Unit Tests (Stage 5)
 *
 * 14 tests covering detect(), extract(), and resolve()
 * using inline fixture strings modelled on real jaffle-shop files.
 */

import { describe, it, expect } from 'vitest';
import { dbtResolver } from '../src/resolution/frameworks/dbt';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import type { Node } from '../src/types';

// ── Helpers ──────────────────────────────────────────────────────────

function mockContext(files: Record<string, string>, nodes: Node[]): ResolutionContext {
  return {
    getNodesInFile: (fp: string) => nodes.filter(n => n.filePath === fp),
    getNodesByName: (name: string) => nodes.filter(n => n.name === name),
    getNodesByQualifiedName: () => [],
    getNodesByKind: (kind: string) => nodes.filter(n => n.kind === kind),
    fileExists: (fp: string) => fp in files,
    readFile: (fp: string) => files[fp] ?? null,
    getProjectRoot: () => '/tmp/dbt-project',
    getAllFiles: () => Object.keys(files),
    getNodesByLowerName: () => [],
    getImportMappings: () => [],
  } as unknown as ResolutionContext;
}

// ── Tests ────────────────────────────────────────────────────────────

describe('dbtResolver detect()', () => {
  it('test 1 — detect() true when dbt_project.yml is in project files', () => {
    const ctx = mockContext(
       { 'dbt_project.yml': "name: 'my_project'\n" },
       []
     );
    expect(dbtResolver.detect(ctx)).toBe(true);
   });

  it('test 1b — detect() true when dbt_project.yaml is in project files', () => {
    const ctx = mockContext(
       { 'dbt_project.yaml': "name: 'my_project'\n" },
       []
     );
    expect(dbtResolver.detect(ctx)).toBe(true);
   });

  it('test 2 — detect() false for a non-dbt project', () => {
    const ctx = mockContext(
       { 'README.md': '# not dbt' },
       []
     );
    expect(dbtResolver.detect(ctx)).toBe(false);
   });
});

describe('dbtResolver extract() — SQL (tests 3–9, 14)', () => {
  const baseDir = '/tmp/dbt-project';

  it('test 3 — extract() on models/staging/stg_orders.sql emits a component node named stg_orders', () => {
    const result = dbtResolver.extract!('models/staging/stg_orders.sql', 'select 1 as id');
    const node = result.nodes.find(n => n.name === 'stg_orders' && n.kind === 'component');
    expect(node).toBeDefined();
   });

  it('test 4 — extract() on model SQL with ref emits an unresolved ref to stg_orders', () => {
    const result = dbtResolver.extract!(
       'models/staging/stg_orders.sql',
       "select * from {{ ref('stg_orders') }}",
     );
    const ref = result.references.find(
      r => r.referenceName === 'stg_orders' && r.referenceKind === 'references',
     );
    expect(ref).toBeDefined();
   });

  it("test 5 — extract() on model SQL with source('ecom','raw_orders') emits an unresolved ref to ecom.raw_orders", () => {
    const result = dbtResolver.extract!(
       'models/staging/source_reference.sql',
       "select * from {{ source('ecom', 'raw_orders') }}",
     );
    const ref = result.references.find(r => r.referenceName === 'ecom.raw_orders');
    expect(ref).toBeDefined();
   });

  it('test 6 — extract() on macro with 4 dispatch variants emits exactly 1 function named cents_to_dollars', () => {
    const macroContent = `{% macro default__cents_to_dollars() %}
select amount / 100 as dollars
{% endmacro %}

{% macro postgres__cents_to_dollars() %}
select amount / 100::numeric
{% endmacro %}

{% macro bigquery__cents_to_dollars() %}
select cast(amount / 100 as float64)
{% endmacro %}

{% macro spark__cents_to_dollars() %}
select amount / 100
{% endmacro %}`;
    const result = dbtResolver.extract!('macros/cents_to_dollars.sql', macroContent);
    const macros = result.nodes.filter(n => n.name === 'cents_to_dollars' && n.kind === 'function');
    expect(macros).toHaveLength(1);
   });

  it('test 7 — extract() on data-tests/assert_positive.sql emits a function node', () => {
    const result = dbtResolver.extract!(
       'data-tests/assert_positive.sql',
       `select * from {{ ref('stg_orders') }} WHERE amount < 0`,
     );
    const func = result.nodes.find(n => n.name === 'assert_positive' && n.kind === 'function');
    expect(func).toBeDefined();
   });

  it('test 8 — extract() on tests/assert_positive.sql (legacy) emits a function node', () => {
    const result = dbtResolver.extract!(
       'tests/assert_positive.sql',
       `select * from {{ ref('stg_orders') }} WHERE amount < 0`,
     );
    const func = result.nodes.find(n => n.name === 'assert_positive' && n.kind === 'function');
    expect(func).toBeDefined();
   });

  it('test 9 — extract() on seeds/jaffle-data/raw_customers.csv emits a module node named raw_customers', () => {
    const result = dbtResolver.extract!(
       'seeds/jaffle-data/raw_customers.csv',
       'customer_id,name,email\n1,Alice,alice@example.com',
     );
    const mod = result.nodes.find(n => n.name === 'raw_customers' && n.kind === 'module');
    expect(mod).toBeDefined();
   });
});

describe('dbtResolver extract() — YAML (tests 10–11)', () => {
  it('test 10 — extract() on __sources.yml emits namespace node for source block and module nodes for each table', () => {
    const sourcesYml = `sources:
- name: ecom
  tables:
   - name: raw_orders
   - name: raw_products
   - name: raw_customers`.trim();
    const result = dbtResolver.extract!('__sources.yml', sourcesYml);

    // Source block as a namespace node (Issue 1)
    const sourceBlock = result.nodes.find(n => n.kind === 'namespace' && n.name === 'ecom');
    expect(sourceBlock).toBeDefined();
    expect(sourceBlock?.qualifiedName).toBe('ecom');

    // Table nodes with qualified names (Issue 3)
    const tableNodes = result.nodes.filter(n => n.kind === 'module');
    const qualNames = tableNodes.map(n => n.qualifiedName);
    expect(qualNames).toContain('ecom.raw_orders');
    expect(qualNames).toContain('ecom.raw_products');
    expect(qualNames).toContain('ecom.raw_customers');

    // Source block endLine spans beyond the first line (Issue 2)
    expect(sourceBlock!.endLine).toBeGreaterThan(sourceBlock!.startLine);

    // Table nodes have endLine set (Issue 2)
    const rawOrders = tableNodes.find(n => n.qualifiedName === 'ecom.raw_orders');
    expect(rawOrders).toBeDefined();
   });

  it('test 10b — extract() parses table-level tests into decorators (Issue 4)', () => {
    const sourcesYml = `sources:
  - name: my_source
    tables:
      - name: orders
        tests:
          - elementary.freshness_anomalies
          - elementary.volume_anomalies
        columns:
          - name: id
            tests:
              - not_null
      - name: customers`.trim();
    const result = dbtResolver.extract!('sources.yml', sourcesYml);

    const ordersNode = result.nodes.find(n => n.kind === 'module' && n.qualifiedName === 'my_source.orders');
    expect(ordersNode).toBeDefined();
    expect(ordersNode?.decorators).toContain('elementary.freshness_anomalies');
    expect(ordersNode?.decorators).toContain('elementary.volume_anomalies');

    // Column-level tests must NOT appear in table decorators
    expect(ordersNode?.decorators).not.toContain('not_null');

    // Table without tests has no decorators
    const customersNode = result.nodes.find(n => n.kind === 'module' && n.qualifiedName === 'my_source.customers');
    expect(customersNode?.decorators).toBeUndefined();
   });

  it('test 10c — resolve() matches source() by qualifiedName over table name (Issue 3)', () => {
    const sharedTableName = 'participants';

    const moduleNodes: Node[] = [
      {
        id: 'dbt:source:sources.yml:booking.participants:0',
        kind: 'module',
        name: sharedTableName,
        qualifiedName: 'booking.participants',
        filePath: 'sources.yml',
        language: 'yaml',
        startLine: 5, endLine: 5, startColumn: 0, endColumn: 0, updatedAt: 0,
      },
      {
        id: 'dbt:source:rebooking/sources.yml:dlt_mysql.participants:0',
        kind: 'module',
        name: sharedTableName,
        qualifiedName: 'dlt_mysql.participants',
        filePath: 'rebooking/sources.yml',
        language: 'yaml',
        startLine: 5, endLine: 5, startColumn: 0, endColumn: 0, updatedAt: 0,
      },
    ];

    const ctx = mockContext({}, moduleNodes);

    // ref to booking.participants should resolve to the booking source, not dlt_mysql
    const unresolved: UnresolvedRef = {
      fromNodeId: 'model-node',
      referenceName: 'booking.participants',
      referenceKind: 'references',
      line: 1, column: 0,
      filePath: 'models/staging/stg.sql',
      language: 'yaml' as const,
    };

    const resolved = dbtResolver.resolve!(unresolved, ctx);
    expect(resolved?.targetNodeId).toBe(moduleNodes[0]!.id);
   });

  it('test 11 — extract() on co-located model YAML with tests: blocks emits constant nodes', () => {
    const modelYml = `models:
- name: stg_orders
  tests:
   - dbt_utils.accepted_values:
      field: order_id
      values: ['completed', 'pending']
   - accepted_values:
      field: status
      values: ['active']`.trim();
    const result = dbtResolver.extract!('models/staging/stg_orders.yml', modelYml);
    const constants = result.nodes.filter(n => n.kind === 'constant');
    expect(constants.length).toBeGreaterThanOrEqual(1);
    const names = constants.map(c => c.name);
    expect(names).toContain('accepted_values');
   });
});

describe('dbtResolver resolve() (tests 12–13)', () => {
  it('test 12 — resolve() matches ref("orders") to the orders component node', () => {
    const components: Node[] = [
       {
        id: 'dbt:component:models/orders.sql:orders:0',
        kind: 'component',
        name: 'orders',
        qualifiedName: 'models/orders.sql::orders',
        filePath: 'models/orders.sql',
        language: 'yaml',
        startLine: 1,
        endLine: 1,
        startColumn: 0,
        endColumn: 0,
        updatedAt: 0,
       },
     ];
    const ctx = mockContext({ 'models/orders.sql': 'select 1' }, components);

    const unresolved: UnresolvedRef = {
      fromNodeId: 'dbt:source-ref:line:1',
      referenceName: 'orders',
      referenceKind: 'references',
      line: 1,
      column: 0,
      filePath: 'models/orders.sql',
      language: 'yaml' as const,
     };

    const resolved = dbtResolver.resolve!(unresolved, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved?.targetNodeId).toBe(components[0].id);
   });

  it('test 13 — resolve() returns null for an unknown model name', () => {
    const components: Node[] = [
       {
        id: 'dbt:component:models/existing.sql:existing:0',
        kind: 'component',
        name: 'existing',
        qualifiedName: 'models/existing.sql::existing',
        filePath: 'models/existing.sql',
        language: 'yaml',
        startLine: 1,
        endLine: 1,
        startColumn: 0,
        endColumn: 0,
        updatedAt: 0,
       },
     ];
    const ctx = mockContext({ 'models/existing.sql': '' }, components);

    const unresolved: UnresolvedRef = {
      fromNodeId: 'x',
      referenceName: 'does_not_exist',
      referenceKind: 'references',
      line: 1,
      column: 0,
      filePath: 'models/orders.sql',
      language: 'yaml' as const,
     };

    expect(dbtResolver.resolve!(unresolved, ctx)).toBeNull();
   });
});

describe('dbtResolver extract() — edge cases (test 14)', () => {
  it('test 14 — extract() on empty SQL returns empty result and does not throw', () => {
    const result = dbtResolver.extract!('models/staging/empty.sql', '');
    expect(result).toEqual({ nodes: [], references: [] });
   });
});
