export interface EntityColumnSpec<TEntity> {
    column: string;
    property: keyof TEntity;
    json?: boolean;
}

/** One serializer for both global and scoped repositories. */
export function serializeEntity<TEntity>(entity: Partial<TEntity>, specs: EntityColumnSpec<TEntity>[]) {
    const columns: string[] = [];
    const values: unknown[] = [];
    for (const spec of specs) {
        const value = entity[spec.property];
        if (value === undefined) continue;
        columns.push(spec.column);
        values.push(spec.json && value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
    }
    return { columns, values, placeholders: columns.map((_, index) => `$${index + 1}`) };
}
