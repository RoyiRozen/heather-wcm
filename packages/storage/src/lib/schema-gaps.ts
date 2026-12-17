/**
 * What schema.ts expects vs what a database has, by name: tables, columns,
 * enum types and enum values. Used by scripts/check-fresh-db-schema.ts (the
 * CI "fresh database" job) to prove that migrate.ts alone builds a brand-new
 * database matching the code (WCM package C, 2026-12-10).
 *
 * Names only. Column types, defaults and constraints are not compared.
 */

import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';

export type SchemaShape = {
  /** table name -> column names */
  tables: Map<string, Set<string>>;
  /** enum type name -> enum values */
  enums: Map<string, Set<string>>;
};

type EnumLike = { enumName: string; enumValues: readonly string[] };

function isEnumLike(value: unknown): value is EnumLike {
  return (
    typeof value === 'function' &&
    typeof (value as Partial<EnumLike>).enumName === 'string' &&
    Array.isArray((value as Partial<EnumLike>).enumValues)
  );
}

/** Reads every exported pgTable and pgEnum of a schema module. */
export function expectedSchemaFromModule(schemaModule: Record<string, unknown>): SchemaShape {
  const tables = new Map<string, Set<string>>();
  const enums = new Map<string, Set<string>>();
  for (const value of Object.values(schemaModule)) {
    if (is(value, PgTable)) {
      const config = getTableConfig(value);
      if (config.schema && config.schema !== 'public') continue;
      const columns = tables.get(config.name) ?? new Set<string>();
      for (const column of config.columns) columns.add(column.name);
      tables.set(config.name, columns);
    } else if (isEnumLike(value)) {
      const values = enums.get(value.enumName) ?? new Set<string>();
      for (const v of value.enumValues) values.add(v);
      enums.set(value.enumName, values);
    }
  }
  return { tables, enums };
}

/** Builds a SchemaShape from information_schema / pg_enum rows. */
export function actualSchemaFromRows(
  columnRows: ReadonlyArray<{ table_name: string; column_name: string }>,
  enumRows: ReadonlyArray<{ type_name: string; enum_value: string }>,
  enumTypeNames: ReadonlyArray<string> = [],
): SchemaShape {
  const tables = new Map<string, Set<string>>();
  for (const row of columnRows) {
    const columns = tables.get(row.table_name) ?? new Set<string>();
    columns.add(row.column_name);
    tables.set(row.table_name, columns);
  }
  const enums = new Map<string, Set<string>>();
  for (const name of enumTypeNames) enums.set(name, new Set());
  for (const row of enumRows) {
    const values = enums.get(row.type_name) ?? new Set<string>();
    values.add(row.enum_value);
    enums.set(row.type_name, values);
  }
  return { tables, enums };
}

export type SchemaGaps = {
  missingTables: string[];
  missingColumns: string[];
  missingEnumTypes: string[];
  missingEnumValues: string[];
};

/** Everything schema.ts expects that the database lacks, sorted. */
export function findSchemaGaps(expected: SchemaShape, actual: SchemaShape): SchemaGaps {
  const missingTables: string[] = [];
  const missingColumns: string[] = [];
  for (const [table, columns] of expected.tables) {
    const have = actual.tables.get(table);
    if (!have) {
      missingTables.push(table);
      continue;
    }
    for (const column of columns) if (!have.has(column)) missingColumns.push(`${table}.${column}`);
  }
  const missingEnumTypes: string[] = [];
  const missingEnumValues: string[] = [];
  for (const [name, values] of expected.enums) {
    const have = actual.enums.get(name);
    if (!have) {
      missingEnumTypes.push(name);
      continue;
    }
    for (const value of values) if (!have.has(value)) missingEnumValues.push(`${name}.${value}`);
  }
  return {
    missingTables: missingTables.sort(),
    missingColumns: missingColumns.sort(),
    missingEnumTypes: missingEnumTypes.sort(),
    missingEnumValues: missingEnumValues.sort(),
  };
}

export function countSchemaGaps(gaps: SchemaGaps): number {
  return (
    gaps.missingTables.length +
    gaps.missingColumns.length +
    gaps.missingEnumTypes.length +
    gaps.missingEnumValues.length
  );
}
