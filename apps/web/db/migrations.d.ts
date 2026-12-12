export function runMigrations(client: {
  query: (text: string, values?: string[]) => Promise<{ rows: { filename: string }[] }>;
}): Promise<void>;

export function listMigrationFiles(): Promise<string[]>;

export function countAppliedMigrations(
  query: (files: string[]) => Promise<{ rows: { applied_count: number | string }[] }>,
  files: string[],
): Promise<number>;
