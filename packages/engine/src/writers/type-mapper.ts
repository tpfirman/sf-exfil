import type { FieldDescribe } from '../discovery/types.js';
import type { ColumnMode } from './types.js';

export type LogicalType =
  | { kind: 'text' }
  | { kind: 'integer' }
  | { kind: 'decimal'; precision: number; scale: number }
  | { kind: 'double' }
  | { kind: 'boolean' }
  | { kind: 'date' }
  | { kind: 'datetime' }
  | { kind: 'time' };

/** Map a Salesforce field to a dialect-neutral type. Text mode makes everything text (lossless). */
export function logicalType(f: Pick<FieldDescribe, 'type' | 'precision' | 'scale'>, mode: ColumnMode = 'typed'): LogicalType {
  if (mode === 'text') return { kind: 'text' };
  switch (f.type) {
    case 'int':
    case 'long':
      return { kind: 'integer' };
    case 'currency':
    case 'double':
    case 'percent': {
      const p = f.precision ?? 0;
      const s = f.scale ?? 0;
      if (p > 0 && p <= 38 && s >= 0 && s <= p) return { kind: 'decimal', precision: p, scale: s };
      if (f.type === 'currency') return { kind: 'decimal', precision: 18, scale: 2 };
      return { kind: 'double' };
    }
    case 'boolean':
      return { kind: 'boolean' };
    case 'date':
      return { kind: 'date' };
    case 'datetime':
      return { kind: 'datetime' };
    case 'time':
      return { kind: 'time' };
    default:
      return { kind: 'text' };
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export const duckdb = {
  type(t: LogicalType): string {
    switch (t.kind) {
      case 'text':
        return 'VARCHAR';
      case 'integer':
        return 'BIGINT';
      case 'decimal':
        return `DECIMAL(${t.precision},${t.scale})`;
      case 'double':
        return 'DOUBLE';
      case 'boolean':
        return 'BOOLEAN';
      case 'date':
        return 'DATE';
      case 'datetime':
        return 'TIMESTAMP';
      case 'time':
        return 'TIME';
    }
  },
  /** SQL expression converting a staged VARCHAR column to the target type. */
  cast(col: string, t: LogicalType): string {
    const c = quoteIdent(col);
    if (t.kind === 'text') return c;
    if (t.kind === 'time') return `CAST(rtrim(${c}, 'Z') AS TIME)`;
    return `CAST(${c} AS ${duckdb.type(t)})`;
  },
};

export const sqlite = {
  type(t: LogicalType): string {
    switch (t.kind) {
      case 'integer':
      case 'boolean':
        return 'INTEGER';
      case 'decimal':
        return 'NUMERIC';
      case 'double':
        return 'REAL';
      default:
        // SQLite has no date types; ISO-8601 text sorts and compares correctly.
        return 'TEXT';
    }
  },
  cast(col: string, t: LogicalType): string {
    const c = quoteIdent(col);
    switch (t.kind) {
      case 'integer':
        return `CAST(${c} AS INTEGER)`;
      case 'decimal':
        return `CAST(${c} AS NUMERIC)`;
      case 'double':
        return `CAST(${c} AS REAL)`;
      case 'boolean':
        return `CASE ${c} WHEN 'true' THEN 1 WHEN 'false' THEN 0 END`;
      default:
        return c;
    }
  },
};
